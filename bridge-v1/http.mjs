import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {timingSafeEqual} from 'node:crypto';
import {Bridge,BridgeError,VERSION,jobSchema,resultSchema,directory} from './bridge.mjs';
import {displayTemplateCatalog} from './presentation.mjs';
import {research} from '../media-v1/research.mjs';
export function createHttpServer(root,token){
  if(typeof token!=='string'||token.trim().length<24)throw new Error('API token must contain at least 24 characters');
  const bridge=new Bridge(root);
  const send=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
  const server=http.createServer(async(req,res)=>{
    try{
      const url=new URL(req.url,'http://localhost');
      if(req.method==='GET'&&url.pathname==='/health'){send(res,200,{protocol_version:VERSION,status:'ok'});return;}
      const provided=Buffer.from(req.headers.authorization||'');const expected=Buffer.from('Bearer '+token.trim());
      if(provided.length!==expected.length||!timingSafeEqual(provided,expected)){send(res,401,{error:{code:'UNAUTHORIZED',message:'Bearer token required'}});return;}
      if(req.method==='GET'){
        if(url.pathname==='/v1/status')send(res,200,bridge.status());
        else if(url.pathname==='/v1/templates')send(res,200,displayTemplateCatalog());
        else if(url.pathname==='/v1/results')send(res,200,bridge.results({limit:Number(url.searchParams.get('limit')||20),offset:Number(url.searchParams.get('offset')||0)}));
        else if(url.pathname==='/v1/schemas/job')send(res,200,jobSchema);
        else if(url.pathname==='/v1/schemas/result')send(res,200,resultSchema);
        else if(url.pathname==='/v1/material')send(res,200,bridge.material({item_id:url.searchParams.get('item_id'),source_id:url.searchParams.get('source_id')}));
        else if(url.pathname==='/v1/jobs/preview')send(res,200,bridge.preview(Number(url.searchParams.get('limit')||1),url.searchParams.get('platform')||undefined));
        else send(res,404,{error:{code:'NOT_FOUND',message:'Unknown endpoint'}});
        return;
      }
      if(req.method!=='POST'){send(res,405,{error:{code:'METHOD_NOT_ALLOWED',message:'Use GET or POST'}});return;}
      if(!String(req.headers['content-type']||'').startsWith('application/json'))throw new BridgeError('CONTENT_TYPE_INVALID','Use application/json',415);
      const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>2*1024*1024)throw new BridgeError('BODY_TOO_LARGE','Request body exceeds 2 MiB',413);chunks.push(chunk);}
      let body;try{body=JSON.parse(Buffer.concat(chunks).toString()||'{}');}catch{throw new BridgeError('JSON_INVALID','Invalid JSON body');}
      if(url.pathname==='/v1/research')send(res,200,await research(bridge.root,body));
      else if(url.pathname==='/v1/material')send(res,200,bridge.material(body));
      else if(url.pathname==='/v1/jobs/seed')send(res,200,bridge.seed());
      else if(url.pathname==='/v1/jobs/claim')send(res,200,bridge.claim(body));
      else if(url.pathname==='/v1/results')send(res,200,bridge.submit(body));
      else if(url.pathname==='/v1/jobs/fail')send(res,200,bridge.fail(body));
      else if(url.pathname==='/v1/jobs/defer')send(res,200,bridge.defer(body));
      else send(res,404,{error:{code:'NOT_FOUND',message:'Unknown endpoint'}});
    }catch(error){send(res,error.status||500,{protocol_version:VERSION,error:{code:error.code||'INTERNAL_ERROR',message:error.message}});}
  });
  server.on('close',()=>bridge.close());server.requestTimeout=30000;server.headersTimeout=15000;
  return server;
}
if(process.argv[1]&&path.resolve(process.argv[1])===path.join(directory,'http.mjs')){
  process.umask(0o077);const options={};for(let i=2;i<process.argv.length;i+=2)options[process.argv[i].replace(/^--/,'')]=process.argv[i+1];
  const root=path.resolve(options.root||path.join(directory,'..'));
  let token=process.env.COLLECTION_BRIDGE_TOKEN;
  if(!token){try{token=fs.readFileSync(path.join(root,'bridge-api-token'),'utf8').trim();}catch{}}
  try{
    const server=createHttpServer(root,token);const host=options.host||'127.0.0.1';const port=Number(options.port||8768);
    server.listen(port,host,()=>process.stderr.write(JSON.stringify({status:'listening',host,port,protocol_version:VERSION})+'\n'));
    server.on('error',e=>{process.stderr.write(e.message+'\n');process.exitCode=1;});
    process.on('SIGTERM',()=>server.close());process.on('SIGINT',()=>server.close());
  }catch(e){process.stderr.write(e.message+'\n');process.exitCode=1;}
}
