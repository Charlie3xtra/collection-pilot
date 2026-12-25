import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {plainText,privateAddress,publicPage,auditExternal} from '../evidence.mjs';
import {quoteOptions} from '../quotations.mjs';
test('source text excludes executable markup and keeps readable evidence',()=>{
 const value=plainText('<nav>noise</nav><main><script>secret()</script><h1>Le Vin</h1><p>地址：长乐路936号 &amp; 参考价</p></main>');
 assert.equal(value,'Le Vin 地址：长乐路936号 & 参考价');assert.ok(!value.includes('secret'));
 assert.equal(privateAddress('127.0.0.1'),true);assert.equal(privateAddress('192.168.31.1'),true);assert.equal(privateAddress('::1'),true);assert.equal(privateAddress('198.18.0.2'),true);assert.equal(privateAddress('198.18.0.2',{proxyDns:true}),false);
});
test('private external sources are rejected before any request reaches a local service',async()=>{
 let received=0;const server=http.createServer((req,res)=>{received++;res.end('Private data');});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 try{const uri='http://127.0.0.1:'+server.address().port+'/';await assert.rejects(publicPage(uri));const audit=await auditExternal({sources:[]},{sources:[{id:'bad',kind:'external_page',uri,quote:'Private data'}]});assert.equal(audit.records[0].state,'restricted');assert.ok(audit.issues.length);assert.equal(received,0);}finally{await new Promise(r=>server.close(r));}
});

test('auditing uses actually retained source text without refetching a now restricted page',async()=>{
 const text='Official project documentation. Compatible with Linux and Wayland.';
 const job={sources:[{id:'research_official',kind:'external_page',uri:'https://example.invalid/docs',retrieval_status:'available_text',text}]};
 const good=await auditExternal(job,{sources:[{id:'research_official',kind:'external_page',uri:'https://example.invalid/docs',quote:'Compatible with Linux and Wayland.'}]});
 assert.deepEqual(good.issues,[]);assert.equal(good.records[0].state,'retrieved');
 const bad=await auditExternal(job,{sources:[{id:'research_official',kind:'external_page',uri:'https://example.invalid/docs',quote:'Unlimited performance and completely free.'}]});
 assert.equal(bad.issues.length,1);
});

test('external audit resolves retained quote IDs, preserving line breaks and rejecting unknown/conflicting IDs',async()=>{
 const text='Official documentation with actual retained evidence.\nThe project supports browser access.\nThe source keeps these exact line breaks.';
 const retained={id:'research_quote_ids',kind:'external_page',uri:'https://example.invalid/quote-ids',retrieval_status:'available_text',text,quote_options:quoteOptions(text)},job={sources:[retained]},option=quoteOptions(text)[0];
 const value={id:retained.id,kind:retained.kind,uri:retained.uri,quote_id:option.id};const good=await auditExternal(job,{sources:[value]});assert.deepEqual(good.issues,[]);assert.equal(value.quote,option.text);assert.ok(value.quote.includes('\n'));
 for(const bad of [{...value,quote:undefined,quote_id:'q_0000000000000000'},{...value,quote:'The project supports browser access.'}]){const audit=await auditExternal(job,{sources:[bad]});assert.ok(audit.issues.length);assert.equal(audit.records[0].state,'retrieved','quotation errors must not be mislabelled as a failed source read');}
});

test('retained windows of the same URL keep their own text and quote IDs during audit',async()=>{
 const uri='https://example.invalid/shared-page',texts=['First actual retained window. The installation section describes the supported operating systems.','Second actual retained window. The pricing section describes usage limits and optional paid features.'];
 const sources=texts.map((text,index)=>({id:'research_window_'+index,kind:'external_page',uri,retrieval_status:'available_text',text,quote_options:quoteOptions(text)})),job={sources};
 const result={sources:sources.map(source=>({id:source.id,kind:source.kind,uri,quote_id:source.quote_options[0].id}))};const audit=await auditExternal(job,result);assert.deepEqual(audit.issues,[]);assert.deepEqual(result.sources.map(source=>source.quote),texts);assert.deepEqual(job.sources.map(source=>source.text),texts);
});

test('external citation aliases retain their actual origin rather than becoming synthetic primary sources',async()=>{
 const text='Official retained platform documentation. The project supports browser, Windows and Android clients.',origin={id:'research_origin',kind:'external_page',uri:'https://example.invalid/platforms',retrieval_status:'available_text',role:'third_party_reference',text,quote_options:quoteOptions(text)},job={sources:[origin]},source={id:'platform_quote',alias_of:origin.id,kind:origin.kind,uri:origin.uri,quote_id:origin.quote_options[0].id};
 const audit=await auditExternal(job,{sources:[source]});assert.deepEqual(audit.issues,[]);const retained=job.sources.find(s=>s.id===source.id);assert.equal(retained.alias_of,origin.id);assert.equal(retained.role,origin.role);assert.equal(retained.text,text);assert.equal(source.quote,text);assert.equal(audit.records[0].alias_of,origin.id);
});
