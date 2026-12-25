import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {usageWithRecovery} from '../usage-recovery.mjs';
function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'forms-auth-recovery-test-'));t.after(()=>{assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('forms-auth-recovery-test-'));fs.rmSync(root,{recursive:true,force:true});});return root;}
test('a keyring startup race restarts once only after a valid cached token exists',async t=>{
 const root=fixture(t),authFile=path.join(root,'auth-test.json');let calls=0;
 const execute=async argv=>{calls++;if(calls===1){fs.writeFileSync(argv.at(-1),'Keyring LoadStoredToken timed out after 5s\nskipping keyring auth\nYou are not logged into Antigravity.');fs.writeFileSync(authFile,JSON.stringify({token:{expiry:new Date(Date.now()+3600000).toISOString()}}));throw new Error('Command timed out');}return '{"response":"TEST usage"}';};
 const result=await usageWithRecovery(['test-binary','-p','/usage'],{execute,logDir:root,authFile});assert.equal(result.recovered,true);assert.equal(calls,2);
});
test('ordinary EOF is not retried as an auth race and unresolved startup is not reported as network',async t=>{
 const root=fixture(t);let calls=0;
 await assert.rejects(usageWithRecovery(['test'],{logDir:root,authFile:path.join(root,'missing.json'),execute:async()=>{calls++;throw new Error('EOF');}}),/EOF/);assert.equal(calls,1);
 await assert.rejects(usageWithRecovery(['test'],{logDir:root,authFile:path.join(root,'missing.json'),execute:async argv=>{fs.writeFileSync(argv.at(-1),'Keyring LoadStoredToken timed out\nskipping keyring auth\nYou are not logged into Antigravity.');throw new Error('Command timed out');}}),error=>error.kind==='executor');
 await assert.rejects(usageWithRecovery(['test'],{logDir:root,authFile:path.join(root,'missing.json'),execute:async argv=>{fs.writeFileSync(argv.at(-1),'You are not logged into Antigravity.\nKeyring LoadStoredToken timed out\nskipping keyring auth\nAuth succeeded');throw new Error('EOF');}}),error=>error.message==='EOF'&&!error.kind);
});
