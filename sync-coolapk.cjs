const {get}=require('./coolapk-public.cjs');
const {enrich}=require('./coolapk-enrich.cjs');
const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs');
const path=require('node:path');
process.umask(0o077);
const root=__dirname;
const uid=process.argv[2];
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const now=()=>new Date().toISOString();
const report={platform:'coolapk',started:now(),scope:'public-collections',authenticated:false,status:'running'};
let lock;
const gathered=new Map();
function saveReport(){
  fs.writeFileSync(path.join(root,'coolapk-last-run.json.tmp'),JSON.stringify(report,null,2));
  fs.renameSync(path.join(root,'coolapk-last-run.json.tmp'),path.join(root,'coolapk-last-run.json'));
  fs.appendFileSync(path.join(root,'coolapk-runs.jsonl'),JSON.stringify(report)+'\n');
}
function normalize(row){
  const placeholder=row.entityType==='itemPlaceHolder';
  const collectionItem=row.collection_item_info;
  const type=placeholder?(collectionItem?.target_type||'unavailable'):row.entityType;
  const id=collectionItem?.target_id??row.id??row.entityId;
  if(!type||id===undefined||id===null)throw new Error('Missing source identity');
  const html=row.message||row.description||(placeholder?collectionItem?.content:'')||'';
  const plain=html.replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim();
  const images=[...new Set([...(row.picArr||[]),row.message_cover,row.pic].filter(x=>typeof x==='string'&&/^https?:\/\//.test(x)))];
  const links=[...html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map(x=>x[1].replace(/&amp;/g,'&'));
  const url=type==='feed'?'https://www.coolapk.com/feed/'+id:row.url?.startsWith('/')?'https://www.coolapk.com'+row.url:row.shareUrl||null;
  return {id:String(id),type,title:(placeholder?plain.slice(0,120):row.message_title||row.title)||plain.slice(0,120)||'[无标题]',url,author:row.username||'',
    description:plain,sourceHtml:html,sourceNotice:placeholder?row.title:null,contentStatus:placeholder?'unavailable-cached-snippet':Number(row.issummary)===1?'summary':'source-text-returned',
    imageUrls:images,links:links.map(x=>{try{return new URL(x,'https://www.coolapk.com').href;}catch{return null;}}).filter(x=>x&&/^https?:\/\//.test(x)),
    publishedAt:row.dateline||row.create_time||null,originalFavoriteAt:collectionItem?.dateline||null,updatedAt:row.lastupdate||null,tags:row.tags||'',
    mediaUrl:row.media_url||null,extraUrl:row.extra_url||null,unavailable:placeholder||Boolean(row.is_hidden)||Number(row.block_status)>0};
}
async function main(){
  if(!/^\d+$/.test(uid||''))throw new Error('Usage: node sync-coolapk.cjs numeric-uid');
  lock=fs.openSync(path.join(root,'sync-coolapk.lock'),'wx');fs.writeFileSync(lock,String(process.pid));
  const profile=await get('/v6/user/profile',{uid});
  if(String(profile.data?.uid)!==uid)throw new Error('Target profile identity mismatch');
  const folders=[];
  const seenFolders=new Set();
  for(let page=1;page<=100;page++){
    await sleep(1000);
    const result=await get('/v6/collection/list',{uid,showDefault:1,page,firstItem:'',lastItem:''});
    if(!Array.isArray(result.data))throw new Error('Unexpected public collection directory');
    if(result.data.length===0)break;
    let added=0;
    for(const f of result.data){if(f.entityType!=='collection')continue;if(!seenFolders.has(String(f.id))){seenFolders.add(String(f.id));folders.push(f);added++;}}
    if(!added)throw new Error('Collection directory pagination stopped progressing');
    if(page===100)throw new Error('Collection directory page limit reached');
  }
  if(!folders.length)throw new Error('No public collection returned; visibility must be verified, not treated as successful deletion.');
  report.folders=[];
  for(const folder of folders){
    await sleep(1000);
    const detail=(await get('/v6/collection/detail',{id:folder.id})).data;
    if(String(detail?.uid)!==uid||Number(detail.is_open)!==1)throw new Error('Collection is not confirmed public and owned by target');
    const seen=new Set();
    let pages=0,terminal=false;
    for(let page=1;page<=100;page++){
      await sleep(1000);
      const result=await get('/v6/collection/itemlist',{id:folder.id,page,listType:'allFeedType',firstItem:'',lastItem:''});
      if(!Array.isArray(result.data))throw new Error('Unexpected public collection item response');
      if(result.data.length===0){terminal=true;break;}
      pages++;
      let added=0;
      for(const row of result.data){
        if(!row.entityType||(row.id===undefined&&row.entityId===undefined))throw new Error('Unrecognized collection entity');
        const item=normalize(row);const key='coolapk:'+item.type+':'+item.id;
        if(!seen.has(key)){seen.add(key);added++;}
        if(!gathered.has(key))gathered.set(key,{key,item,folders:[]});
        const source=gathered.get(key).folders;
        if(!source.some(f=>String(f.id)===String(folder.id)))source.push({id:folder.id,title:folder.title});
      }
      console.log(JSON.stringify({event:'public-collection-page',collectionId:folder.id,page,returned:result.data.length,unique:seen.size}));
      if(!added)throw new Error('Collection pagination stopped progressing');
    }
    const expected=Number(detail.item_num);
    report.folders.push({id:folder.id,title:detail.title,expected:Number.isFinite(expected)?expected:null,fetched:seen.size,pages,terminalPageReached:terminal});
    if(!terminal)throw new Error('Public collection did not reach terminal page');
  }
  const db=new DatabaseSync(path.join(root,'collections.sqlite'));
  try{
    db.exec('PRAGMA busy_timeout=5000');
    db.exec(`CREATE TABLE IF NOT EXISTS items (key TEXT PRIMARY KEY,platform TEXT NOT NULL,title TEXT NOT NULL,url TEXT,author TEXT,first_seen TEXT NOT NULL,last_seen TEXT NOT NULL,raw_json TEXT NOT NULL,source_folders_json TEXT NOT NULL,analysis_status TEXT NOT NULL DEFAULT 'pending');`);
    const exists=db.prepare('SELECT key FROM items WHERE key=?');
    const insert=db.prepare('INSERT INTO items (key,platform,title,url,author,first_seen,last_seen,raw_json,source_folders_json) VALUES (?,?,?,?,?,?,?,?,?)');
    // Bound network work outside the database transaction. Revisit summaries
    // first; a failed public request keeps every previously stored field.
    const old=db.prepare('SELECT raw_json FROM items WHERE key=?');let enriched=0;const enrichmentDeadline=Date.now()+120000;let enrichmentBlocked=false;
    const pending=[...gathered.values()].sort((a,b)=>Number(b.item.contentStatus==='summary')-Number(a.item.contentStatus==='summary'));
    for(const entry of pending){
      const previous=old.get(entry.key);const cached=previous?JSON.parse(previous.raw_json):null;
      if(cached?.contentStatus==='source-text-returned'&&(entry.item.contentStatus==='summary'||cached.description.length>entry.item.description.length))entry.item={...entry.item,...cached};
      if(enrichmentBlocked||Date.now()>=enrichmentDeadline||enriched>=20||Date.now()-Date.parse(cached?.enrichmentCheckedAt||'')<86400000)continue;
      await sleep(1000);entry.item=await enrich(entry.item,{get});enriched++;enrichmentBlocked=!!entry.item.enrichmentBlocked;
    }
    report.enriched=enriched;
    report.enrichmentBlocked=enrichmentBlocked;
    const update=db.prepare('UPDATE items SET last_seen=?,raw_json=? WHERE key=?');
    const markUnavailable=db.prepare("UPDATE items SET analysis_status='source_unavailable' WHERE key=?");
    let added=0;db.exec('BEGIN IMMEDIATE');
    try{
      for(const {key,item,folders} of gathered.values()){
        if(exists.get(key)){const cached=JSON.parse(old.get(key).raw_json);update.run(report.started,JSON.stringify({...cached,...item}),key);continue;}
        insert.run(key,'coolapk',item.title,item.url,item.author,report.started,report.started,JSON.stringify(item),JSON.stringify(folders));
        if(item.unavailable)markUnavailable.run(key);
        added++;
      }
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
    const rows=db.prepare("SELECT key,title,url,author,first_seen,analysis_status,raw_json FROM items WHERE platform='coolapk' ORDER BY first_seen DESC,key").all();
    const exported=rows.map(({raw_json,...item})=>({...item,...JSON.parse(raw_json)}));
    fs.writeFileSync(path.join(root,'coolapk-collections.json.tmp'),JSON.stringify(exported,null,2));
    fs.renameSync(path.join(root,'coolapk-collections.json.tmp'),path.join(root,'coolapk-collections.json'));
    const gaps=report.folders.some(f=>f.expected!==null&&f.expected!==f.fetched);
    Object.assign(report,{status:gaps?'success_with_gaps':'success',fetchedUnique:gathered.size,added,alreadyStored:gathered.size-added,storedPlatformTotal:rows.length,storedAllPlatformsTotal:db.prepare('SELECT count(*) AS n FROM items').get().n,summaryOnly:exported.filter(x=>x.contentStatus==='summary').length,unavailable:exported.filter(x=>x.unavailable).length,finished:now()});
    saveReport();console.log(JSON.stringify(report));
  }finally{db.close();}
}
main().catch(error=>{Object.assign(report,{status:'failed',error:error.message,finished:now()});saveReport();console.error(JSON.stringify(report));process.exitCode=1;}).finally(()=>{if(lock!==undefined){fs.closeSync(lock);fs.unlinkSync(path.join(root,'sync-coolapk.lock'));}});
