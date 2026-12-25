// Real end-to-end validation. This runner never imports manually researched answers.
import fs from 'node:fs';
import path from 'node:path';
import {Bridge} from '../bridge-v1/bridge.mjs';
import {analyzeBatch} from './batch.mjs';
import {readMaterials,materialDirectory} from './materials.mjs';
const args={};for(let i=2;i<process.argv.length;i+=2)args[process.argv[i].replace(/^--/,'')]=process.argv[i+1];
const root=path.resolve(args.root||'.');
const ids=JSON.parse(fs.readFileSync(path.join(root,'validation-items.json')));
if(ids.length!==7||new Set(ids).size!==7)throw Error('Exactly seven nominated real saved items required');
const bridge=new Bridge(root);
const suiteFile=path.join(root,'seven-validation-suite.json');let suite;
try{suite=JSON.parse(fs.readFileSync(suiteFile));}catch{suite={started_at:new Date().toISOString(),items:ids};fs.writeFileSync(suiteFile,JSON.stringify(suite),{mode:0o600});}
if(JSON.stringify(suite.items)!==JSON.stringify(ids))throw Error('Validation suite item identities changed');
const report={mode:'seven-real-items',state:'running',started_at:suite.started_at,attempt_started_at:new Date().toISOString(),outcomes:[]};
const target=path.join(root,'seven-validation-progress.json');
const save=()=>{fs.writeFileSync(target+'.tmp',JSON.stringify(report,null,2));fs.renameSync(target+'.tmp',target);};
try{
 bridge.seed();
 for(const item_id of ids){const prior=bridge.db.prepare('SELECT b.result_json FROM bridge_results b JOIN bridge_jobs j ON j.id=b.job_id WHERE j.item_key=? ORDER BY b.submitted_at DESC LIMIT 1').get(item_id);if(!prior||!JSON.parse(prior.result_json).answer)bridge.requestAnalysis({item_id});}
 const pending=ids.filter(id=>bridge.db.prepare("SELECT 1 FROM bridge_jobs WHERE item_key=? AND state='queued' AND retry_after<=? AND NOT EXISTS(SELECT 1 FROM bridge_jobs busy WHERE busy.item_key=? AND busy.state='leased')").get(id,Date.now(),id));
 const readiness=id=>{const row=bridge.db.prepare('SELECT raw_json FROM items WHERE key=?').get(id),raw=JSON.parse(row.raw_json),m=readMaterials(root,id);let r={};try{r=JSON.parse(fs.readFileSync(path.join(materialDirectory(root,id),'research.json')));}catch{}return (raw.poi?100:0)+((raw.links||[]).length+(String(raw.intro||raw.description||'').match(/https?:\/\//g)||[]).length)*20+(r.sources||[]).filter(s=>s.state==='retrieved'&&s.kind==='external_page').length*10+(m?.transcript?.text?10:0)+(m?.frames?.length||0);};
 pending.sort((a,b)=>readiness(b)-readiness(a));
 for(let offset=0;offset<pending.length;offset+=2){await analyzeBatch(root,pending.slice(offset,offset+2).map(item_key=>({item_key})),{concurrency:2,report,save});}
 const rows=bridge.db.prepare('SELECT j.item_key,b.result_json,b.submitted_at FROM bridge_results b JOIN bridge_jobs j ON j.id=b.job_id ORDER BY b.submitted_at').all();
 const latest=new Map(rows.map(r=>[r.item_key,r]));
 const checks=ids.map(id=>{
  const row=latest.get(id),result=row&&JSON.parse(row.result_json),answer=result?.answer;
  const required=answer?.fields.filter(f=>f.required)||[];
  const known=answer?.fields.filter(f=>['source_claim','externally_verified'].includes(f.status)&&f.value&&f.source_ids.length)||[];
  return {item_id:id,submitted_at:row?.submitted_at||null,answer_status:answer?.status||'missing',required:required.length,answered:required.filter(f=>known.includes(f)).length,actionable_fields:known.length,pass:!!answer&&known.length>0&&answer.status!=='unanswered',result};
 });
 report.checks=checks;report.passed=checks.filter(c=>c.pass).length;report.state=report.passed===7?'ready_for_review':'needs_repair';
 report.caveat='Seven actual model runs, not seeded manual answers. Passing means sourced actionable answers plus honest gaps; identity resolution and original-text restrictions remain visible. Human review of actual field values is required before release.';
}catch(error){report.state='failed';report.error=error.message;process.exitCode=1;}
finally{report.finished_at=new Date().toISOString();save();bridge.close();}
