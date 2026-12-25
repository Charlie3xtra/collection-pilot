// stdio MCP adapter. Remote mode also works without the collectors or SQLite.
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {CallToolRequestSchema,ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {displayTemplateCatalog} from './presentation.mjs';
import {research} from '../media-v1/research.mjs';
const directory=path.dirname(fileURLToPath(import.meta.url));
const resultSchema=JSON.parse(fs.readFileSync(path.join(directory,'schemas/result.schema.json')));
delete resultSchema.$id;delete resultSchema.$schema;
const object=(properties={},required=[])=>({type:'object',properties,required,additionalProperties:false});
const tools=[
  {name:'collection_research',description:'Investigate a concrete missing answer. Collect full description and limited relevant comments, search public pages, read a discovered URL, or append a frame at a requested second. Returns actual retained evidence, coverage, restrictions and checkpoints. Search snippets are discovery only. Does not alter collection jobs or submit answers. Android Douyin AI is deferred.',inputSchema:object({item_id:{type:'string',maxLength:300},action:{type:'string',enum:['investigate','search','read','comments','seek_frame','image','places']},query:{type:'string',maxLength:500},city:{type:'string',maxLength:100},url:{type:'string',maxLength:3000},at_seconds:{type:'number',minimum:0},image_index:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:20}},['item_id','action'])},
  {name:'collection_status',description:'Read collection counts, collector state, and analysis queue state.',inputSchema:object()},
  {name:'collection_results',description:'Read stored analysis results with source references.',inputSchema:object({limit:{type:'integer',minimum:1,maximum:100},offset:{type:'integer',minimum:0}})},
  {name:'collection_seed',description:'Create missing analysis jobs from collected items. Repeated calls do not duplicate jobs.',inputSchema:object()},
  {name:'collection_claim',description:'Lease pending analysis jobs. Keep lease_token for submission; inspect material limits before analysis.',inputSchema:object({worker:{type:'string',minLength:1,maxLength:100},limit:{type:'integer',minimum:1,maximum:20},lease_seconds:{type:'integer',minimum:60,maximum:7200},item_id:{type:'string',maxLength:300}},['worker'])},
  {name:'collection_submit',description:'Submit a schema-compliant result with sources. Schema and evidence checks run before storage.',inputSchema:object({lease_token:{type:'string'},result:resultSchema},['lease_token','result'])},
  {name:'collection_fail',description:'Release a failed job for retry, up to three attempts.',inputSchema:object({job_id:{type:'string'},lease_token:{type:'string'},error:{type:'string',minLength:1,maxLength:2000}},['job_id','lease_token','error'])},
  {name:'collection_result_schema',description:'Read the full JSON schema for analysis output.',inputSchema:object()},
  {name:'collection_defer',description:'Release an infrastructure failure without consuming a content attempt; claims respect retry_at. Use for quota, model capacity or connectivity failures.',inputSchema:object({job_id:{type:'string'},lease_token:{type:'string'},error:{type:'string',minLength:1,maxLength:2000},retry_at:{type:'string'}},['job_id','lease_token','error','retry_at'])},
  {name:'collection_material',description:'Read an actual prepared video keyframe as an image. Optional region crops normalized coordinates and rotate fixes upside-down text; use these to inspect small menus, subtitles, URLs, and labels. Use item_id and source_id from the claimed job. A pointer alone is not visual evidence.',inputSchema:object({item_id:{type:'string'},source_id:{type:'string'},rotate:{type:'integer',enum:[0,90,180,270]},region:object({x:{type:'number',minimum:0,maximum:1},y:{type:'number',minimum:0,maximum:1},width:{type:'number',exclusiveMinimum:0,maximum:1},height:{type:'number',exclusiveMinimum:0,maximum:1}},['x','y','width','height'])},['item_id','source_id'])},
  {name:'collection_templates',description:'Read seven frontend display templates. Choose a matching presentation template; never invent missing coordinates, prices, or images.',inputSchema:object()},
];
const readOnly=process.env.COLLECTION_BRIDGE_READ_ONLY==='1';
const readable=new Set(['collection_status','collection_results','collection_result_schema','collection_templates','collection_material','collection_research']);
const base=process.env.COLLECTION_BRIDGE_URL?.replace(/\/$/,'');
let bridge;
if(!base){const {Bridge}=await import('./bridge.mjs');bridge=new Bridge(process.env.COLLECTION_BRIDGE_ROOT||path.join(directory,'..'));}
async function invoke(name,args){
  if(readOnly&&!readable.has(name))throw new Error('This worker connection is read-only');
  if(name==='collection_result_schema')return JSON.parse(fs.readFileSync(path.join(directory,'schemas/result.schema.json')));
  if(name==='collection_templates')return displayTemplateCatalog();
  if(!base){
    if(name==='collection_research')return research(bridge.root,args);
    const methods={collection_status:'status',collection_results:'results',collection_seed:'seed',collection_claim:'claim',collection_submit:'submit',collection_fail:'fail',collection_defer:'defer',collection_material:'material'};
    if(!methods[name])throw new Error('Unknown tool');return bridge[methods[name]](args);
  }
  const routes={collection_research:['POST','/v1/research'],collection_defer:['POST','/v1/jobs/defer'],collection_material:['POST','/v1/material'],collection_status:['GET','/v1/status'],collection_results:['GET','/v1/results?'+new URLSearchParams(args)],collection_seed:['POST','/v1/jobs/seed'],collection_claim:['POST','/v1/jobs/claim'],collection_submit:['POST','/v1/results'],collection_fail:['POST','/v1/jobs/fail']};
  if(!routes[name])throw new Error('Unknown tool');
  const token=process.env.COLLECTION_BRIDGE_TOKEN;if(!token)throw new Error('COLLECTION_BRIDGE_TOKEN is required for remote mode');
  const [method,route]=routes[name];
  const response=await fetch(base+route,{method,redirect:'error',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:method==='POST'?JSON.stringify(args||{}):undefined,signal:AbortSignal.timeout(name==='collection_research'?180000:25000)});
  const value=await response.json();if(!response.ok)throw new Error(value.error?.message||'Bridge HTTP '+response.status);return value;
}
const server=new Server({name:'collection-bridge',version:'1.0.0'},{capabilities:{tools:{}}});
server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:readOnly?tools.filter(t=>readable.has(t.name)):tools}));
server.setRequestHandler(CallToolRequestSchema,async request=>{
  try{const value=await invoke(request.params.name,request.params.arguments||{});return request.params.name==='collection_material'?{content:[{type:'image',data:value.data_base64,mimeType:value.mime_type},{type:'text',text:(value.kind==='image'?'已归档的原内容图片。':'关键帧时间 '+value.at_seconds+' 秒，来源为当前收藏视频。')+(value.transformed?'已按要求裁切或旋转以辨认文字。':'')}]}:{content:[{type:'text',text:JSON.stringify(value)}]};}
  catch(error){return {isError:true,content:[{type:'text',text:JSON.stringify({error:{message:error.message}})}]};}
});
await server.connect(new StdioServerTransport());
process.on('SIGTERM',async()=>{await server.close();bridge?.close();process.exit(0);});
