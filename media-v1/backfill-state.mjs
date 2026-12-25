// Persistent history generations. This module never writes personal web state.
import {createHash,randomBytes} from 'node:crypto';
import {Bridge,makeJob} from '../bridge-v1/bridge.mjs';
const now=()=>new Date().toISOString();
const jobId=(run,item)=>'job_'+createHash('sha256').update('history-rebuild|'+run+'|'+item).digest('hex').slice(0,24);
const finished=state=>['complete','complete_with_gaps'].includes(state);
export class BackfillStore{
 constructor(root){
  this.bridge=new Bridge(root);this.db=this.bridge.db;this.root=this.bridge.root;
  this.db.exec(`CREATE TABLE IF NOT EXISTS backfill_runs(id TEXT PRIMARY KEY,state TEXT NOT NULL,concurrency INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,finished_at TEXT);
   CREATE TABLE IF NOT EXISTS backfill_items(run_id TEXT NOT NULL,item_key TEXT NOT NULL,job_id TEXT,state TEXT NOT NULL DEFAULT 'pending',reason TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(run_id,item_key),FOREIGN KEY(run_id) REFERENCES backfill_runs(id));
   CREATE INDEX IF NOT EXISTS backfill_items_job ON backfill_items(job_id);
   CREATE INDEX IF NOT EXISTS backfill_items_state ON backfill_items(run_id,state);`);
  this.runId=this.db.prepare("SELECT id FROM backfill_runs ORDER BY CASE WHEN state IN ('complete','complete_with_gaps') THEN 1 ELSE 0 END,created_at DESC,id DESC LIMIT 1").get()?.id||null;
 }
 close(){this.bridge.close();}
 start({run_id,concurrency=5}={}){
  if(!Number.isInteger(concurrency)||concurrency<1||concurrency>5)throw Error('concurrency must be 1..5');
  if(run_id!==undefined&&(typeof run_id!=='string'||!/^[a-zA-Z0-9_-]{1,100}$/.test(run_id)))throw Error('Invalid history run_id');
  this.bridge.transaction(()=>{
   const active=this.db.prepare("SELECT * FROM backfill_runs WHERE state NOT IN ('complete','complete_with_gaps') ORDER BY created_at DESC,id DESC LIMIT 1").get();
   if(active&&run_id&&active.id!==run_id)throw Error('Another history generation is unfinished');
   const existing=run_id?this.db.prepare('SELECT * FROM backfill_runs WHERE id=?').get(run_id):active||this.db.prepare('SELECT * FROM backfill_runs ORDER BY created_at DESC,id DESC LIMIT 1').get();
   if(existing){this.runId=existing.id;return;}
   this.runId=run_id||'history_'+Date.now()+'_'+randomBytes(4).toString('hex');const at=now();
   this.db.prepare("INSERT INTO backfill_runs VALUES(?,'running',?,?,?,NULL)").run(this.runId,concurrency,at,at);
   this.db.prepare("INSERT INTO backfill_items(run_id,item_key,state,updated_at) SELECT ?,key,'pending',? FROM items ORDER BY first_seen,key").run(this.runId,at);
  });
  return this.reconcile();
 }
 reconcile(){
  if(!this.runId)return this.status();
  const run=this.db.prepare('SELECT * FROM backfill_runs WHERE id=?').get(this.runId);if(!run||finished(run.state))return this.status();
  this.bridge.transaction(()=>{
   this.bridge.reclaim();const stamp=now(),at=Date.now();
   const members=this.db.prepare('SELECT * FROM backfill_items WHERE run_id=? ORDER BY rowid').all(this.runId);
   const update=this.db.prepare('UPDATE backfill_items SET job_id=?,state=?,reason=?,updated_at=? WHERE run_id=? AND item_key=?');
   for(const member of members){
    if(member.job_id){
     const job=this.db.prepare('SELECT j.*,r.job_id AS result_id FROM bridge_jobs j LEFT JOIN bridge_results r ON r.job_id=j.id WHERE j.id=?').get(member.job_id);
     const state=job?.result_id?'completed':job?.state==='leased'?'active':job?.state==='queued'?(job.retry_after>at?'deferred':'queued'):'failed';
     update.run(member.job_id,state,!job?'bound_job_missing':state==='failed'?'content_attempts_exhausted':null,stamp,this.runId,member.item_key);continue;
    }
    // A pre-existing active task is never adopted as this generation's result.
    if(this.db.prepare("SELECT 1 FROM bridge_jobs WHERE item_key=? AND state='leased' LIMIT 1").get(member.item_key)){
     update.run(null,'waiting_existing',null,stamp,this.runId,member.item_key);continue;
    }
    const row=this.db.prepare('SELECT * FROM items WHERE key=?').get(member.item_key);let fresh;
    try{fresh=row&&makeJob(row,this.root);}catch{}
    if(!fresh){
     this.db.prepare("UPDATE bridge_jobs SET state='superseded',updated_at=? WHERE item_key=? AND state='queued'").run(stamp,member.item_key);
     update.run(null,'blocked_source',row?'source_unavailable':'item_missing',stamp,this.runId,member.item_key);continue;
    }
    const id=jobId(this.runId,member.item_key),retry=Number(this.db.prepare('SELECT max(retry_after) AS until FROM bridge_jobs WHERE item_key=? AND retry_after>?').get(member.item_key,at)?.until||0);fresh.job_id=id;
    this.db.prepare('INSERT OR IGNORE INTO bridge_jobs(id,item_key,input_json,state,attempts,retry_after,created_at,updated_at) VALUES(?,?,?,\'queued\',0,?,?,?)').run(id,member.item_key,JSON.stringify(fresh),retry,stamp,stamp);
    this.db.prepare("UPDATE bridge_jobs SET state='superseded',updated_at=? WHERE item_key=? AND state='queued' AND id<>?").run(stamp,member.item_key,id);
    update.run(id,retry>at?'deferred':'queued',null,stamp,this.runId,member.item_key);
   }
   const current=this.status();this.db.prepare('UPDATE backfill_runs SET state=?,updated_at=?,finished_at=? WHERE id=?').run(current.state,stamp,finished(current.state)?stamp:null,this.runId);
  });
  return this.status();
 }
 candidates({limit=5,exclude=[]}={}){
  if(!Number.isInteger(limit)||limit<1||limit>10000)throw Error('limit must be 1..10000');
  if(!this.runId)return [];
  const excluded=JSON.stringify([...exclude].filter(value=>typeof value==='string'));
  return this.db.prepare(`SELECT m.item_key,j.id AS job_id,j.retry_after FROM backfill_items m JOIN bridge_jobs j ON j.id=m.job_id
   WHERE m.run_id=? AND j.state='queued' AND j.retry_after<=? AND m.item_key NOT IN (SELECT value FROM json_each(?)) AND j.id NOT IN (SELECT value FROM json_each(?))
   AND NOT EXISTS(SELECT 1 FROM bridge_jobs busy WHERE busy.item_key=m.item_key AND busy.state='leased') ORDER BY m.rowid LIMIT ?`).all(this.runId,Date.now(),excluded,excluded,limit);
 }
 status(){
  const global_active_job_ids=this.db.prepare("SELECT id FROM bridge_jobs WHERE state='leased' AND lease_until>? ORDER BY id").all(Date.now()).map(row=>row.id);
  const global_active=global_active_job_ids.length;
  const base={run_id:this.runId,state:'idle',total:0,completed:0,queued:0,active:0,deferred:0,failed:0,blocked_source:0,pending:0,retry_at:null,global_active,global_active_job_ids};
  if(!this.runId)return base;
  const run=this.db.prepare('SELECT * FROM backfill_runs WHERE id=?').get(this.runId);if(!run)return base;
  const members=this.db.prepare('SELECT m.*,j.state AS job_state,j.retry_after,j.lease_until,r.job_id AS result_id FROM backfill_items m LEFT JOIN bridge_jobs j ON j.id=m.job_id LEFT JOIN bridge_results r ON r.job_id=j.id WHERE m.run_id=?').all(this.runId),future=[],at=Date.now();
  base.total=members.length;base.concurrency=run.concurrency;
  for(const member of members){
   if(member.result_id)base.completed++;
   else if(member.job_id&&member.job_state==='leased')base.active++;
   else if(member.job_id&&member.job_state==='queued'){if(member.retry_after>at){base.deferred++;future.push(member.retry_after);}else base.queued++;}
   else if(member.job_id)base.failed++;
   else if(member.state==='blocked_source')base.blocked_source++;
   else{base.pending++;const busy=this.db.prepare("SELECT min(lease_until) until FROM bridge_jobs WHERE item_key=? AND state='leased' AND lease_until>?").get(member.item_key,at);if(busy?.until)future.push(busy.until);}
  }
  const unfinished=base.queued+base.active+base.deferred+base.pending;
  base.state=!unfinished?(base.failed||base.blocked_source?'complete_with_gaps':'complete'):base.active||base.queued?'running':'waiting';
  if(future.length)base.retry_at=new Date(Math.min(...future)).toISOString();
  return base;
 }
}
