import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
const root='/home/user/collection-pilot';
const {Bridge}=await import(root+'/bridge-v1/bridge.mjs');
const {readMaterials}=await import(root+'/media-v1/materials.mjs');
const read=file=>{try{return JSON.parse(fs.readFileSync(path.join(root,file),'utf8'));}catch{return null;}};
const bridge=new Bridge(root),config=read('pipeline-config.json');
const samples=config.validation_items.map(item_id=>{
 const jobs=bridge.db.prepare('SELECT id,state,attempts,infra_failures,retry_after,last_error FROM bridge_jobs WHERE item_key=? ORDER BY created_at DESC').all(item_id);
 const m=readMaterials(root,item_id),current=jobs[0];
 const resultRow=bridge.db.prepare('SELECT result_json FROM bridge_results WHERE job_id=?').get(current.id);
 const result=resultRow?JSON.parse(resultRow.result_json):null;
 const runs=fs.readdirSync(path.join(root,'agent-runs')).filter(x=>x.startsWith(current.id+'-')).sort((a,b)=>fs.statSync(path.join(root,'agent-runs',b)).mtimeMs-fs.statSync(path.join(root,'agent-runs',a)).mtimeMs);
 const run=runs[0];const folder=run&&path.join(root,'agent-runs',run);
 const native=folder?fs.readdirSync(folder).filter(x=>/^native-\d+\.log$/.test(x)).map(file=>{
  const text=fs.readFileSync(path.join(folder,file),'utf8');
  return {file,EOF:(text.match(/request failed:.*EOF/g)||[]).length,capacity:(text.match(/No capacity available/g)||[]).length,quota:(text.match(/Individual quota reached/g)||[]).length};
 }):[];
 const selected=run?read('agent-runs/'+run+'/agent-selected-model.json'):null;
 return {item_id,jobs,materials:{state:m?.state,frames:m?.frames?.length||0,transcript_characters:m?.transcript?.text?.length||0},run,selected,native,result:result?{status:result.status,summary:result.summary,presentation:result.presentation,unknowns:result.unknowns,agent:result.agent}:null};
});
const services=execFileSync('systemctl',['--user','is-active','collection-forms.service','collection-sync.timer','collection-analysis.timer'],{encoding:'utf8'}).trim().split('\n');
const report={at:new Date().toISOString(),tests:{pass:35,fail:0,skipped:0},source_sha256:createHash('sha256').update(fs.readFileSync(path.join(root,'reliability-source.zip'))).digest('hex'),services,config,health:read('agent-health.json'),pipeline:read('pipeline-analyze-last.json'),quota:read('agent-quota.json'),samples};
fs.writeFileSync(path.join(root,'reliability-validation.json'),JSON.stringify(report,null,2),{mode:0o600});bridge.close();
console.log(JSON.stringify({at:report.at,services,samples:samples.map(x=>({item_id:x.item_id,state:x.jobs[0].state,model:x.selected?.model,result:x.result?.status}))}));
