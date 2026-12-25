// Promote only reviewed machine results; preserve production raw data and state.
// Deploy through deploy-reviewed.py for whole-DB/material rollback on any failure.
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {Bridge,makeJob} from '../bridge-v1/bridge.mjs';
import {materialDirectory,enrichJob,artifactFile} from './materials.mjs';
import {inspectRelease} from './release-check.mjs';

const expectedIds=new Set(['douyin:aweme:7701471452412100426','bilibili:2:117489165928025','bilibili:2:114476615532723','douyin:aweme:7698328092175876465','douyin:aweme:7700946223242946553','coolapk:feed:69823708','bilibili:2:117392093022107']);
const digest=x=>createHash('sha256').update(x).digest('hex');
const canonical=x=>JSON.stringify(x,(_,value)=>value&&typeof value==='object'&&!Array.isArray(value)?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b))):value);
const assetPattern=/^(?:manifest\.json|research\.json|frame-\d{2}\.jpg)$/;
const sameIdentity=(a,b)=>{try{return new URL(a).href===new URL(b).href;}catch{return false;}};
function safeDirectory(root,itemId){
 const directory=materialDirectory(root,itemId);let cursor=directory;
 while(cursor!==root){if(fs.existsSync(cursor)&&fs.lstatSync(cursor).isSymbolicLink())throw Error('Symlinked material path rejected');const parent=path.dirname(cursor);if(parent===cursor)throw Error('Material path escaped root');cursor=parent;}
 return directory;
}
function mergeExternalReceipts(job,input){
 for(const receipt of input.sources){
  if(receipt.kind!=='external_page'||receipt.retrieval_status!=='available_text'||!receipt.text)continue;
  const index=job.sources.findIndex(s=>s.id===receipt.id),existing=job.sources[index];
  if(existing&&(!sameIdentity(existing.uri,receipt.uri)||existing.kind!==receipt.kind))throw Error('Retained receipt identity conflict: '+receipt.id);
  if(!existing)job.sources.push(structuredClone(receipt));
  else if(existing.retrieval_status!=='available_text')job.sources[index]=structuredClone(receipt);
 }
 return job;
}
function readAccess(root){
 const file=path.join(root,'material-access.jsonl');if(!fs.existsSync(file))return [];
 if(fs.lstatSync(file).isSymbolicLink()||!fs.lstatSync(file).isFile())throw Error('Unsafe material access log');
 return fs.readFileSync(file,'utf8').split(/\r?\n/).filter(Boolean).map(line=>{try{return JSON.parse(line);}catch{return null;}}).filter(Boolean);
}
export function buildPromotionPlan(from,to,{inspect=inspectRelease}={}){
 from=fs.realpathSync(path.resolve(from));to=fs.realpathSync(path.resolve(to));if(from===to)throw Error('Distinct validation and production roots required');
 const review=JSON.parse(fs.readFileSync(path.join(from,'seven-release-review.json'),'utf8'));
 if(review.approved!==true||!Array.isArray(review.items)||review.items.length!==7||new Set(review.items.map(x=>x.item_id)).size!==7||review.items.some(x=>!expectedIds.has(x.item_id)))throw Error('Root approval of the exact seven reviewed machine results is required');
 const release=inspect(from);
 if(release.automated_ready!==true||release.suite_valid!==true||release.case_count!==7||release.cases.length!==7||new Set(release.cases.map(c=>c.item_id)).size!==7||release.cases.some(c=>!expectedIds.has(c.item_id)||c.blocking?.length))throw Error('Current seven-item release check has blocking findings');
 const source=new DatabaseSync(path.join(from,'collections.sqlite'),{readOnly:true}),target=new DatabaseSync(path.join(to,'collections.sqlite'),{readOnly:true});
 const items=[];
 try{
  if(source.prepare("SELECT 1 FROM bridge_jobs WHERE state='leased' LIMIT 1").get()||target.prepare("SELECT 1 FROM bridge_jobs WHERE state='leased' LIMIT 1").get())throw Error('Staging and production must have no active leases');
  for(const item of review.items){
   const row=source.prepare('SELECT b.result_json,j.input_json,j.id FROM bridge_results b JOIN bridge_jobs j ON j.id=b.job_id WHERE j.item_key=? ORDER BY b.submitted_at DESC LIMIT 1').get(item.item_id);
   if(!row||digest(row.result_json)!==item.result_sha256)throw Error('Reviewed result changed: '+item.item_id);
   const result=JSON.parse(row.result_json),input=JSON.parse(row.input_json),productionRow=target.prepare('SELECT * FROM items WHERE key=?').get(item.item_id);
   if(!productionRow||input.item.id!==item.item_id||productionRow.platform!==input.item.platform||!sameIdentity(productionRow.url,input.item.url))throw Error('Production item identity changed: '+item.item_id);
   if(result.job_id!==row.id||!result.answer||!['usable','partial_usable','needs_identity_resolution'].includes(result.answer.status))throw Error('No actionable reviewed machine answer: '+item.item_id);
   const base=makeJob(productionRow,to);if(!base)throw Error('Production source unavailable: '+item.item_id);
   // Preview the reviewed material copy while retaining the production raw row.
   const anticipated=enrichJob(from,base);anticipated.job_id=result.job_id;anticipated.investigation=structuredClone(input.investigation);mergeExternalReceipts(anticipated,input);
   const candidate=structuredClone(result);
   try{Bridge.prototype.checkEvidence.call(null,anticipated,candidate);}catch(error){throw Error('Production evidence mismatch for '+item.item_id+': '+error.message+'; original/raw rows and machine facts will not be overwritten');}
   for(const source of result.sources.filter(s=>s.kind==='image')){
    const asset=artifactFile(from,item.item_id,source.id);if(!asset)throw Error('Reviewed retained image is missing or changed: '+item.item_id+'/'+source.id);
   }
   const directory=safeDirectory(from,item.item_id),targetDirectory=safeDirectory(to,item.item_id),assets=[];
   if(!fs.existsSync(directory))throw Error('Reviewed material directory missing: '+item.item_id);
   for(const name of fs.readdirSync(directory)){
    if(!assetPattern.test(name))continue;const file=path.join(directory,name),stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.isSymbolicLink())throw Error('Unsafe reviewed material asset');
    const destination=path.join(targetDirectory,name);if(fs.existsSync(destination)&&(fs.lstatSync(destination).isSymbolicLink()||!fs.lstatSync(destination).isFile()))throw Error('Unsafe production material asset');
    assets.push({name,sha256:digest(fs.readFileSync(file))});
   }
   items.push({item_id:item.item_id,result_sha256:item.result_sha256,source_job_id:row.id,result,input,assets,notes:item.notes});
  }
  // Import only actual read receipts; never manufacture a new read timestamp.
  const access=readAccess(from).filter(r=>expectedIds.has(r.item_id)&&/^frame_\d+$/.test(r.source_id||'')&&/^[a-f0-9]{64}$/.test(r.sha256||'')&&Number.isFinite(Date.parse(r.at)));
  return {from,to,review,items,access,release_summary:release.summary};
 }finally{source.close();target.close();}
}
export function promoteReviewed(from,to,{checkOnly=false,inspect=inspectRelease}={}){
 const plan=buildPromotionPlan(from,to,{inspect});
 if(checkOnly)return {state:'preflight_passed',reviewed:plan.items.length,read_receipts:plan.access.length,production_raw_unchanged:true};
 const target=new Bridge(plan.to),outcomes=[];
 try{
  target.db.exec('CREATE TABLE IF NOT EXISTS analysis_imports(source_hash TEXT PRIMARY KEY,item_key TEXT NOT NULL,source_job_id TEXT NOT NULL,target_job_id TEXT NOT NULL,imported_at TEXT NOT NULL,review_json TEXT NOT NULL)');
  for(const item of plan.items){
   if(target.db.prepare('SELECT 1 FROM analysis_imports WHERE source_hash=?').get(item.result_sha256)){outcomes.push({item_id:item.item_id,state:'already_imported'});continue;}
   if(target.db.prepare("SELECT 1 FROM bridge_jobs WHERE state='leased' LIMIT 1").get())throw Error('An analysis lease appeared during promotion');
   const materialFrom=safeDirectory(plan.from,item.item_id),materialTo=safeDirectory(plan.to,item.item_id);fs.mkdirSync(materialTo,{recursive:true,mode:0o700});
   for(const asset of item.assets){
    const file=path.join(materialFrom,asset.name);if(fs.lstatSync(file).isSymbolicLink())throw Error('Reviewed asset replaced by symlink');const bytes=fs.readFileSync(file);if(digest(bytes)!==asset.sha256)throw Error('Reviewed asset changed during promotion');
    const temporary=path.join(materialTo,asset.name+'.promoting-'+randomBytes(6).toString('hex'));try{fs.writeFileSync(temporary,bytes,{mode:0o600,flag:'wx'});fs.renameSync(temporary,path.join(materialTo,asset.name));}finally{if(fs.existsSync(temporary))fs.unlinkSync(temporary);}
   }
   target.requestAnalysis({item_id:item.item_id});const claim=target.claim({worker:'reviewed-validation-import',item_id:item.item_id,limit:1,lease_seconds:300}).claims[0];if(!claim)throw Error('Unable to lease production revision');
   mergeExternalReceipts(claim.job,item.input);target.db.prepare('UPDATE bridge_jobs SET input_json=? WHERE id=?').run(JSON.stringify(claim.job),claim.job.job_id);
   const result=structuredClone(item.result);result.job_id=claim.job.job_id;const accepted=target.submit({lease_token:claim.lease_token,result});
   target.db.prepare('INSERT INTO analysis_imports VALUES(?,?,?,?,?,?)').run(item.result_sha256,item.item_id,item.source_job_id,claim.job.job_id,new Date().toISOString(),JSON.stringify({reviewed_at:plan.review.reviewed_at,notes:item.notes}));
   outcomes.push({item_id:item.item_id,answer_status:result.answer.status,...accepted});
  }
  const file=path.join(plan.to,'material-access.jsonl'),existing=readAccess(plan.to),seen=new Set(existing.map(r=>digest(canonical(r)))),additional=[];
  for(const receipt of plan.access){const key=digest(canonical(receipt));if(seen.has(key))continue;seen.add(key);additional.push(receipt);}
  if(additional.length){const content=fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';fs.appendFileSync(file,(content&&!content.endsWith('\n')?'\n':'')+additional.map(r=>JSON.stringify(r)).join('\n')+'\n',{mode:0o600});}
  return {promoted:outcomes.length,outcomes,imported_read_receipts:additional.length,production_raw_unchanged:true};
 }finally{target.close();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args={};for(let i=2;i<process.argv.length;i++){const key=process.argv[i].replace(/^--/,'');args[key]=key==='check-only'?true:process.argv[++i];}
 if(!args.from||!args.to)throw Error('--from and --to are required');
 console.log(JSON.stringify(promoteReviewed(args.from,args.to,{checkOnly:!!args['check-only']}),null,2));
}
