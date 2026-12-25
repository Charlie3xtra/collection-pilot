import test from 'node:test';import assert from 'node:assert/strict';
import {publicRoutes,readPublicBody} from '../public-transport.mjs';
test('domestic public merchant pages prefer direct while other public sites retain the configured proxy',()=>{
 assert.deepEqual(publicRoutes('https://you.ctrip.com/food/shanghai2/123.html',{proxy:'http://127.0.0.1:7890'}),['direct','proxy']);
 assert.deepEqual(publicRoutes('https://shanghai-zine.com/listings/23123/',{proxy:'http://127.0.0.1:7890'}),['proxy','direct']);
 assert.deepEqual(publicRoutes('https://you.ctrip.com.evil.test/',{proxy:'http://127.0.0.1:7890'}),['proxy','direct']);
 assert.throws(()=>publicRoutes('https://user:pass@example.com/'),/Unsupported/);assert.throws(()=>publicRoutes('https://example.com/',{headers:{Cookie:'secret'}}),/authenticated/);
});
test('a public proxy restriction can retry the ordinary direct path once and retains transport diagnostics',async()=>{
 const calls=[];let now=1000;
 const result=await readPublicBody('https://example.com/',{timeout:20000},{proxy:'http://127.0.0.1:7890',now:()=>now,read:async(_,options)=>{calls.push(options);now+=100;if(options.route==='proxy')throw Error('HTTP 403');return {html:'Actual public address',status:200};}});
 assert.deepEqual(calls.map(c=>c.route),['proxy','direct']);assert.equal(calls[1].deadline,calls[0].deadline);assert.equal(result.transport.attempts[0].http_status,403);assert.equal(result.transport.route,'direct');
});
test('rate limits and login boundaries never switch routes; deadlines are shared rather than reset',async()=>{
 for(const code of [401,412,429,451]){let calls=0;await assert.rejects(readPublicBody('https://example.com/',{timeout:20000},{proxy:'http://127.0.0.1:7890',read:async()=>{calls++;throw Error('HTTP '+code);}}),new RegExp(String(code)));assert.equal(calls,1);}
 let now=1,calls=0;await assert.rejects(readPublicBody('https://example.com/',{timeout:100},{proxy:'http://127.0.0.1:7890',now:()=>now,read:async()=>{calls++;now+=101;throw Error('TLS timeout');}}),/timeout/);assert.equal(calls,1);
});
