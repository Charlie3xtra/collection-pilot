import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {readMaterials,materialDirectory} from '../media-v1/materials.mjs';
import {answerFor,answerCoverage} from '../bridge-v1/answer.mjs';
import {templates,templateIds,safeUrl,chooseTemplate,resolveLocation} from './templates.mjs';

function backfillProgress(root){
  try{
    const file=path.join(root,'backfill-last.json');if(fs.statSync(file).size>64*1024)return null;
    const value=JSON.parse(fs.readFileSync(file,'utf8'));if(!value||typeof value!=='object'||Array.isArray(value)||typeof value.run_id!=='string'||!value.run_id||typeof value.state!=='string')return null;
    const count=n=>Array.isArray(n)?n.length:Number.isFinite(n)&&n>=0?Math.min(1000000000,Math.floor(n)):0;
    const date=x=>typeof x==='string'&&Number.isFinite(Date.parse(x))?x:null;
    const progress={run_id:value.run_id.slice(0,160),state:value.state.slice(0,80)};
    for(const key of ['total','completed','queued','active','deferred','failed','blocked_source','pending'])progress[key]=count(value[key]);
    progress.concurrency=Math.min(5,Math.max(1,count(value.concurrency)||5));progress.retry_at=date(value.retry_at);progress.updated_at=date(value.updated_at);
    if(typeof value.resource_wait==='string')progress.resource_wait=value.resource_wait.slice(0,240);
    else if(value.resource_wait===true)progress.resource_wait=true;
    else if(value.resource_wait&&typeof value.resource_wait==='object'){
      progress.resource_wait={};for(const key of ['reason','message'])if(typeof value.resource_wait[key]==='string')progress.resource_wait[key]=value.resource_wait[key].slice(0,240);
      for(const key of ['available_memory_mb','required_memory_mb','available_disk_mb'])if(Number.isFinite(value.resource_wait[key]))progress.resource_wait[key]=count(value.resource_wait[key]);
    }
    return progress;
  }catch{return null;}
}

export class LibraryStore{
  constructor(root){
    this.root=path.resolve(root);const file=path.join(this.root,'collections.sqlite');
    if(!fs.existsSync(file))throw new Error('Collection database does not exist at '+file);
    this.db=new DatabaseSync(file);this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS web_item_state(item_key TEXT PRIMARY KEY,pinned INTEGER NOT NULL DEFAULT 0,is_read INTEGER NOT NULL DEFAULT 0,notes TEXT NOT NULL DEFAULT '',template_override TEXT,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS web_sessions(token_hash TEXT PRIMARY KEY,expires_at INTEGER NOT NULL);
    `);
    // Additive migration: existing pins, notes and sessions remain intact.
    const columns=new Set(this.db.prepare('PRAGMA table_info(web_item_state)').all().map(x=>x.name));
    if(!columns.has('archived'))this.db.exec('ALTER TABLE web_item_state ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
    if(!columns.has('archived_at'))this.db.exec('ALTER TABLE web_item_state ADD COLUMN archived_at TEXT');
    this.cache=null;
  }
  close(){this.db.close();}
  images(row){
    const raw=typeof row.raw_json==='string'?JSON.parse(row.raw_json):row.raw||{};
    const result=row.result_json?JSON.parse(row.result_json):null;
    return [...new Set([...(result?.presentation?.images||[]),raw.cover,...(raw.imageUrls||[])].map(safeUrl).filter(Boolean).map(uri=>{const u=new URL(uri);if(u.protocol==='http:'&&['hdslb.com','coolapk.com','coolapkmarket.com'].some(h=>u.hostname===h||u.hostname.endsWith('.'+h)))u.protocol='https:';return u.href;}))].slice(0,12);
  }
  snapshot(){
    const version=this.db.prepare('PRAGMA data_version').get().data_version;
    if(this.cache&&this.cache.version===version&&Date.now()-this.cache.at<2000)return this.cache.items;
    const rows=this.db.prepare(`SELECT i.*,(SELECT state FROM bridge_jobs current_job WHERE current_job.item_key=i.key ORDER BY created_at DESC,id DESC LIMIT 1) AS job_state,(SELECT last_error FROM bridge_jobs current_job WHERE current_job.item_key=i.key ORDER BY created_at DESC,id DESC LIMIT 1) AS job_error,(SELECT updated_at FROM bridge_jobs current_job WHERE current_job.item_key=i.key ORDER BY created_at DESC,id DESC LIMIT 1) AS job_updated_at,r.result_json,r.submitted_at,w.pinned,w.is_read,w.notes,w.template_override,w.archived,w.archived_at
      FROM items i LEFT JOIN bridge_jobs j ON j.item_key=i.key LEFT JOIN bridge_results r ON r.job_id=j.id
      LEFT JOIN web_item_state w ON w.item_key=i.key ORDER BY i.first_seen DESC,i.key DESC,r.submitted_at DESC`).all();
    const unique=new Map();
    const versions=this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='item_analysis_versions'").get()?new Map(this.db.prepare('SELECT item_key,material_version,strategy_version FROM item_analysis_versions').all().map(x=>[x.item_key,x])):new Map();
    for(const row of rows){
      if(unique.has(row.key))continue;
      const raw=JSON.parse(row.raw_json);const result=row.result_json?JSON.parse(row.result_json):null;
      const display=chooseTemplate(row,raw,result,row.template_override);
      const description=String(raw.description||raw.intro||'').slice(0,40000);
      const imageUrls=this.images(row);const materials=readMaterials(this.root,row.key);const frames=(materials?.frames||[]).filter(f=>/^frame_\d+$/.test(f.id));
      let research=null;try{research=JSON.parse(fs.readFileSync(path.join(materialDirectory(this.root,row.key),'research.json'),'utf8'));}catch{}
      const answer=answerFor(result,display.template),coverage=answerCoverage(answer);
      const sourceMap=new Map((research?.sources||[]).map(source=>[source.id,source]));
      for(const source of result?.sources||[])if(!sourceMap.has(source.id))sourceMap.set(source.id,{...source,state:!answer.legacy&&source.kind!=='image'?'retrieved':'declared'});
      const sourceRecords=[...sourceMap.values()],roles={};for(const source of sourceRecords)roles[source.role||'unspecified']=(roles[source.role||'unspecified']||0)+1;
      const unavailable=!!(raw.unavailable||raw._detailMissing||raw.attr||row.analysis_status==='source_unavailable');
      const retained=frames.map(f=>({source_id:f.id,url:'/api/artifact?id='+encodeURIComponent(row.key)+'&source='+f.id+'&v='+f.sha256.slice(0,12),alt:f.kind==='image'?'已归档的原内容图片':'视频关键帧 · '+f.at_seconds+' 秒',at_seconds:f.at_seconds}));const remote=imageUrls.map((_,i)=>({url:'/api/media?id='+encodeURIComponent(row.key)+'&index='+i,alt:row.title+' · 图片 '+(i+1)}));const images=[...retained,...(materials?.media_kind==='images'&&retained.length?[]:remote)];if(result?.presentation?.primary_source_id)images.sort((a,b)=>Number(b.source_id===result.presentation.primary_source_id)-Number(a.source_id===result.presentation.primary_source_id));
      const item={id:row.key,platform:row.platform,title:row.title,author:row.author||'',url:safeUrl(row.url),first_seen:row.first_seen,
        excerpt:(result?.summary||description).slice(0,480),text:description,status:unavailable?'source_unavailable':result?.status||'pending',
        categories:result?.categories||[],tags:result?.tags||[],display:{...display,accent:result?.presentation?.accent||templates.find(t=>t.id===display.template).accent},
        presentation:result?.presentation||null,location:resolveLocation(result?.presentation,result?.sources),
        answer,coverage,source_form:row.platform==='coolapk'?'article':raw.imageUrls?.length?'image':'video',
        investigation:{job:{state:row.job_state||null,error:row.job_error||null,updated_at:row.job_updated_at||null},material:{state:materials?.state||'not_prepared',completeness:raw.contentStatus==='summary'?'summary_only':materials?.transcript?.text||frames.length?'partial':row.platform==='coolapk'?'partial':'metadata_only',version:versions.get(row.key)?.material_version||result?.answer?.material_version||null,strategy_version:versions.get(row.key)?.strategy_version||null,frames:frames.length,original_image_count:materials?.original_image_count||imageUrls.length,has_transcript:!!materials?.transcript?.text},sources:{total:sourceRecords.length,retrieved:sourceRecords.filter(s=>s.state==='retrieved').length,restricted:sourceRecords.filter(s=>s.state==='restricted').length,roles},next_action:research?.next_action||answer.next_action||null},
        images,
        material_status:materials?.state||'not_prepared',job_state:row.job_state||null,
        image_count:images.length,original_image_count:materials?.original_image_count||imageUrls.length,duration_seconds:raw.durationSeconds||result?.presentation?.video?.duration_seconds||null,
        source_kind:row.platform==='coolapk'?'动态':row.platform==='bilibili'&&raw.type===24?'剧集':raw.imageUrls?.length?'图集':'视频',
        completeness:raw.contentStatus==='summary'?'summary':row.platform==='coolapk'?'source_text_returned':'metadata_only',
        pinned:!!row.pinned,is_read:!!row.is_read,notes:row.notes||'',template_override:row.template_override||null,archived:!!row.archived,archived_at:row.archived_at||null,
        analysis:result,analyzed_at:row.submitted_at||null};
      item.search=(item.title+' '+description+' '+(result?.summary||'')+' '+item.author+' '+item.tags.join(' ')+' '+item.categories.join(' ')+' '+JSON.stringify(result?.entities||[])+' '+JSON.stringify(result?.presentation||{})+' '+JSON.stringify(answer)).toLocaleLowerCase();
      unique.set(row.key,item);
    }
    const items=[...unique.values()];this.cache={version,at:Date.now(),items};return items;
  }
  publicItem(item,detail=false){
    const {search,text,notes,analysis,...rest}=item;
    if(detail)return {...rest,text,notes,analysis};
    return {...rest,has_notes:!!notes,analysis:analysis?{status:analysis.status,summary:analysis.summary,unknowns:analysis.unknowns,sources:analysis.sources}:null};
  }
  list({q='',template='',platform='',status='',answer_status='',form='',category='',view='',sort='newest',offset=0,limit=30}={}){
    if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(offset)||offset<0)throw Object.assign(new Error('Invalid pagination'),{status:400});
    const query=String(q).trim().toLocaleLowerCase().slice(0,300);let items=this.snapshot().filter(item=>item.archived===(view==='archived')&&(!query||item.search.includes(query))&&(!template||item.display.template===template)&&(!platform||item.platform===platform)&&(!category||item.categories.includes(category))&&(!status||item.status===status)&&(!answer_status||item.answer.status===answer_status)&&(!form||item.source_form===form)&&(view!=='pinned'||item.pinned)&&(view!=='unread'||!item.is_read)&&(view!=='needs_review'||['partial_usable','needs_identity_resolution','unanswered'].includes(item.answer.status)));
    if(sort==='curated'){const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());const keys=new Map(items.map(x=>[x.id,createHash('sha256').update(day+'|'+x.id).digest('hex')]));const rank=x=>Number(x.pinned)*4+Number(Date.now()-Date.parse(x.first_seen)<6*3600000)*2+Number(!!x.analysis);items.sort((a,b)=>rank(b)-rank(a)||keys.get(a.id).localeCompare(keys.get(b.id)));}
    else if(sort==='oldest')items.sort((a,b)=>a.first_seen.localeCompare(b.first_seen)||a.id.localeCompare(b.id));
    else if(sort==='title')items.sort((a,b)=>a.title.localeCompare(b.title,'zh-CN'));
    else if(sort==='pinned')items.sort((a,b)=>Number(b.pinned)-Number(a.pinned)||b.first_seen.localeCompare(a.first_seen));
    else if(sort==='updated')items.sort((a,b)=>Number(!!b.analyzed_at)-Number(!!a.analyzed_at)||(a.analyzed_at&&b.analyzed_at?b.analyzed_at.localeCompare(a.analyzed_at):b.first_seen.localeCompare(a.first_seen))||a.id.localeCompare(b.id));
    return {total:items.length,offset,limit,items:items.slice(offset,offset+limit).map(i=>this.publicItem(i))};
  }
  detail(id){const item=this.snapshot().find(x=>x.id===id);if(!item)throw Object.assign(new Error('收藏不存在'),{status:404});return this.publicItem(item,true);}
  update(id,body){
    if(!body||typeof body!=='object'||Array.isArray(body))throw Object.assign(new Error('Invalid state'),{status:400});
    const keys=Object.keys(body);if(!keys.length||keys.some(k=>!['pinned','is_read','notes','template_override','archived'].includes(k)))throw Object.assign(new Error('Unknown state field'),{status:400});
    if(('archived'in body&&typeof body.archived!=='boolean')||('pinned'in body&&typeof body.pinned!=='boolean')||('is_read'in body&&typeof body.is_read!=='boolean')||('notes'in body&&(typeof body.notes!=='string'||body.notes.length>20000))||('template_override'in body&&body.template_override!==null&&!templateIds.has(body.template_override)))throw Object.assign(new Error('Invalid state value'),{status:400});
    const current=this.detail(id);const next={...current,...body};
    const now=new Date().toISOString();const archivedAt=next.archived?(current.archived_at||now):null;
    this.db.prepare(`INSERT INTO web_item_state(item_key,pinned,is_read,notes,template_override,archived,archived_at,updated_at) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(item_key) DO UPDATE SET pinned=excluded.pinned,is_read=excluded.is_read,notes=excluded.notes,template_override=excluded.template_override,archived=excluded.archived,archived_at=excluded.archived_at,updated_at=excluded.updated_at`).run(id,Number(next.pinned),Number(next.is_read),next.notes,next.template_override,Number(next.archived),archivedAt,now);
    this.cache=null;return this.detail(id);
  }
  overview(){
    const pipeline={configured:false};try{const cfg=JSON.parse(fs.readFileSync(path.join(this.root,'pipeline-config.json')));pipeline.configured=true;pipeline.enabled=!!cfg.enabled;pipeline.batch_size=cfg.batch_size??2;pipeline.concurrency=Math.min(5,Math.max(1,Number(cfg.concurrency)||1));pipeline.daily_limit=cfg.daily_limit===null?null:cfg.daily_limit??24;}catch{}try{const h=JSON.parse(fs.readFileSync(path.join(this.root,'agent-health.json')));pipeline.agent={status:h.status,updated_at:h.updated_at,worker:h.worker,reason:h.reason,message:h.message,retry_at:h.retry_at,model:h.model};}catch{}for(const stage of ['collect','analyze']){try{const r=JSON.parse(fs.readFileSync(path.join(this.root,'pipeline-'+stage+'-last.json')));pipeline[stage]={state:r.state,finished_at:r.finished_at||null,started_at:r.started_at,error:r.error||null,retry_at:r.retry_at};}catch{}}
    pipeline.backfill=backfillProgress(this.root);
    const allItems=this.snapshot();const items=allItems.filter(x=>!x.archived);const platforms={},types={},categories={};
    for(const i of items){platforms[i.platform]=(platforms[i.platform]||0)+1;types[i.display.template]=(types[i.display.template]||0)+1;for(const c of i.categories)categories[c]=(categories[c]||0)+1;}
    const jobs=Object.fromEntries(this.db.prepare('SELECT state,count(*) AS n FROM bridge_jobs GROUP BY state').all().map(x=>[x.state,Number(x.n)]));
    jobs.active=Number(this.db.prepare("SELECT count(*) n FROM bridge_jobs WHERE state='leased' AND lease_until>?").get(Date.now()).n);
    const collectors={};for(const [platform,file] of Object.entries({bilibili:'last-run.json',douyin:'douyin-last-run.json',coolapk:'coolapk-last-run.json'})){
      try{const data=JSON.parse(fs.readFileSync(path.join(this.root,file)));collectors[platform]={status:data.status,finished:data.finished||null,has_gaps:data.status==='success_with_gaps',error:data.error||null};}catch{collectors[platform]={status:'not_run',finished:null};}
    }
    const answer_counts=Object.fromEntries(['usable','partial_usable','needs_identity_resolution','unanswered'].map(state=>[state,items.filter(x=>x.answer.status===state).length]));
    const audited=items.filter(x=>x.analysis?.answer&&!x.answer.legacy),coverage={items:audited.length,required:audited.reduce((n,x)=>n+x.coverage.required,0),answered:audited.reduce((n,x)=>n+x.coverage.answered,0)};coverage.ratio=coverage.required?coverage.answered/coverage.required:0;
    // A current run is authoritative over an old, expired waiting banner.
    if(pipeline.analyze?.state==='running'&&Date.parse(pipeline.analyze.started_at)>Date.parse(pipeline.agent?.updated_at||'1970-01-01'))pipeline.agent={...pipeline.agent,status:'running',reason:null,message:'正在按收藏问题查找答案',retry_at:null};
    return {pipeline,answer_counts,coverage,last_analyzed_at:items.map(x=>x.analyzed_at).filter(Boolean).sort().at(-1)||null,total:items.length,all_total:allItems.length,archived:allItems.length-items.length,analyzed:items.filter(x=>x.analysis).length,pending:items.filter(x=>x.status==='pending').length,unavailable:items.filter(x=>x.status==='source_unavailable').length,pinned:items.filter(x=>x.pinned).length,unread:items.filter(x=>!x.is_read).length,platforms,types,categories,jobs,collectors,
      mapped:items.filter(x=>x.location?.embeddable).length,templates,
      spotlight:items.filter(x=>x.images.length&&x.status!=='source_unavailable'&&['travel','place'].includes(x.display.template)).sort((a,b)=>(a.platform==='coolapk')-(b.platform==='coolapk')).slice(0,3).map(x=>this.publicItem(x)),
      latest_collected_at:Object.values(collectors).map(x=>x.finished).filter(Boolean).sort().at(-1)||null};
  }
  points(){return this.snapshot().filter(x=>!x.archived&&x.location).map(x=>({id:x.id,title:x.presentation?.place?.name||x.title,template:x.display.template,location:x.location,address:x.presentation?.place?.address||null,image:x.images[0]||null}));}
  media(id,index){const row=this.db.prepare('SELECT i.raw_json,r.result_json FROM items i LEFT JOIN bridge_jobs j ON j.item_key=i.key LEFT JOIN bridge_results r ON r.job_id=j.id WHERE i.key=? ORDER BY r.submitted_at DESC LIMIT 1').get(id);if(!row)return null;return this.images(row)[index]||null;}
}
