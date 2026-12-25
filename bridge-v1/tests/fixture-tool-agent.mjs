// Offline test agent: exercises the real retained-research and worker pathway.
import fs from 'node:fs';
import {research} from '../../media-v1/research.mjs';
import {quoteOptions} from '../../media-v1/quotations.mjs';
const [jobFile,resultFile,root]=process.argv.slice(2),job=JSON.parse(fs.readFileSync(jobFile));
if(!job.item.id.startsWith('bilibili:test:'))throw Error('Fixture only accepts synthetic test items');
const response=await research(root,{item_id:job.item.id,action:'read',url:'https://example.invalid/worker-docs'},
 {request:async()=>({html:'<main><h1>Offline fixture documentation</h1><p>This fixture project supports browser access without installing a desktop client.</p></main>',final_uri:'https://example.invalid/worker-docs'})});
const source=response.sources.find(s=>s.state==='retrieved'),original=job.sources.find(s=>s.id==='original');if(!source)throw Error('Actual research retention failed');
const citation='fixture_docs_quote';
fs.writeFileSync(resultFile,JSON.stringify({protocol_version:'1.0',job_id:job.job_id,status:'complete',summary:'Offline worker integration test.',categories:['测试'],tags:[],entities:[],sources:[
 {id:original.id,kind:original.kind,uri:original.uri,quote_id:quoteOptions(original.text)[0].id,retrieved_at:new Date().toISOString()},
 {id:citation,alias_of:source.id,kind:source.kind,uri:source.uri,quote_id:quoteOptions(source.text)[0].id,retrieved_at:source.retrieved_at}],unknowns:['Optional current price is unknown.'],agent:{name:'fixture-tool-agent'},
 answer:{intent:'tool',status:'usable',material_version:job.investigation.material_version,strategy_version:job.investigation.strategy_version,fields:[{key:'access',label:'使用方式',value:'浏览器访问',status:'source_claim',provenance:'cross_checked',source_ids:[citation],required:true}],blocking_gaps:[],nonblocking_gaps:['现价未知']}}));
