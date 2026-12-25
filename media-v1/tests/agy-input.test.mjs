import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {runAgy,promptTransport} from '../agy-exec.mjs';

function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'agy-input-test-'));t.after(()=>{assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('agy-input-test-'));fs.rmSync(root,{recursive:true,force:true});});return root;}
test('a prompt larger than 128 KiB reaches a real child process unchanged through stdin',async t=>{
 const root=fixture(t),script=path.join(root,'read-input.mjs');fs.writeFileSync(script,"import{createHash}from'node:crypto';let chunks=[];for await(const chunk of process.stdin)chunks.push(chunk);const data=Buffer.concat(chunks);console.log(JSON.stringify({bytes:data.length,sha256:createHash('sha256').update(data).digest('hex'),promptFlag:process.argv.includes('-p'),format:process.argv[process.argv.indexOf('--input-format')+1]}));");
 const prompt='\r\n'+'汉字😀 exact payload '.repeat(20000)+'终点\r\n',bytes=Buffer.from(prompt,'utf8');assert.ok(bytes.length>128*1024);
 const stdout=await runAgy([process.execPath,script,'-p',prompt,'--model','fixture'],{timeout:10000,cwd:root,logFile:path.join(root,'native.log'),model:'fixture'}),received=JSON.parse(stdout);
 assert.equal(received.bytes,bytes.length);assert.equal(received.sha256,createHash('sha256').update(bytes).digest('hex'));assert.equal(received.promptFlag,false);assert.equal(received.format,'text');
});
test('small prompt argv remains compatible and empty print flags are not used for large stdin input',()=>{
 const args=['agy','-p','/usage','--output-format','json'];assert.deepEqual(promptTransport(args),{argv:args,input:undefined,transport:'argv'});
 const converted=promptTransport(['agy','--prompt','x'.repeat(150000),'--output-format','json']);assert.equal(converted.argv.includes('--prompt'),false);assert.equal(converted.argv.includes('-p'),false);assert.equal(converted.input.length,150000);
});
test('synchronous E2BIG keeps a bounded launch diagnostic instead of disappearing as an opaque executor error',{skip:process.platform!=='linux'},async t=>{
 const root=fixture(t);await assert.rejects(runAgy([process.execPath,'--version','x'.repeat(512*1024)],{timeout:5000,cwd:root,logFile:path.join(root,'native.log'),model:'fixture'}),error=>error.code==='E2BIG'&&error.failure.error_code==='E2BIG'&&error.failure.diagnostic==='spawn E2BIG'&&error.message.length<100);assert.equal(fs.existsSync(path.join(root,'native.log')),false);
});
