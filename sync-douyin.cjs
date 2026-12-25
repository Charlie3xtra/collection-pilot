const {chromium} = require('playwright-core');
const {DatabaseSync} = require('node:sqlite');
const fs = require('node:fs');
const refreshPointers = require('./media-v1/pointers.cjs');
const path = require('node:path');
process.umask(0o077);
const root = __dirname;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const report = {platform:'douyin', started:new Date().toISOString(), scope:'saved-videos', status:'running'};
const items = new Map();
const pending = new Set();
let context, lock, terminal = false, batches = 0, failure;
let invalidCount = 0;
let invalidAcrossPages = 0;
const seenBatches = new Set();
function saveReport() {
  fs.writeFileSync(path.join(root,'douyin-last-run.json.tmp'), JSON.stringify(report,null,2));
  fs.renameSync(path.join(root,'douyin-last-run.json.tmp'),path.join(root,'douyin-last-run.json'));
  fs.appendFileSync(path.join(root,'douyin-runs.jsonl'),JSON.stringify(report)+'\n');
}
function normalize(a) {
  if(typeof a.aweme_id!=='string' || !/^\d+$/.test(a.aweme_id)) throw new Error('Invalid stable content ID');
  return {
    id:a.aweme_id, type:a.aweme_type, description:a.desc||'', publishedAt:a.create_time,
    author:a.author?.nickname||'', authorId:a.author?.uid||null, durationSeconds:(a.video?.duration||0)/1000,
    cover:a.video?.cover?.url_list?.[0]||a.images?.[0]?.url_list?.[0]||null,
    imageUrls:(a.images||[]).map(x=>x.url_list?.[0]).filter(Boolean),
    playbackUrls:a.video?.play_addr?.url_list||[], poi:a.poi_info||null,
    anchor:a.anchor_info?{title:a.anchor_info.title,content:a.anchor_info.content,type:a.anchor_info.type}:null,
    hashtags:(a.text_extra||[]).map(x=>x.hashtag_name).filter(Boolean),
    unavailable:a.status?.is_delete===true || a.status?.is_prohibited===true,
  };
}
async function persist() {
  const db = new DatabaseSync(path.join(root,'collections.sqlite'));
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS items (key TEXT PRIMARY KEY,platform TEXT NOT NULL,title TEXT NOT NULL,url TEXT,author TEXT,first_seen TEXT NOT NULL,last_seen TEXT NOT NULL,raw_json TEXT NOT NULL,source_folders_json TEXT NOT NULL,analysis_status TEXT NOT NULL DEFAULT 'pending');`);
    const exists=db.prepare('SELECT key,raw_json FROM items WHERE key=?');
    const insert=db.prepare('INSERT INTO items (key,platform,title,url,author,first_seen,last_seen,raw_json,source_folders_json) VALUES (?,?,?,?,?,?,?,?,?)');
    const update=db.prepare('UPDATE items SET last_seen=?,raw_json=? WHERE key=?');
    let added=0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for(const item of items.values()) {
        const key='douyin:aweme:'+item.id;
        const previous=exists.get(key);if(previous){update.run(report.started,JSON.stringify(refreshPointers(JSON.parse(previous.raw_json),item)),key);continue;}
        insert.run(key,'douyin',item.description.slice(0,160),'https://www.douyin.com/video/'+item.id,item.author,report.started,report.started,JSON.stringify(item),'[]');
        added++;
      }
      db.exec('COMMIT');
    } catch(error) {db.exec('ROLLBACK');throw error;}
    const rows=db.prepare("SELECT key,title,url,author,first_seen,analysis_status,raw_json FROM items WHERE platform='douyin' ORDER BY first_seen DESC,key").all();
    const exported=rows.map(({raw_json,...item})=>{
      const source=JSON.parse(raw_json);
      return {...item,description:source.description,duration:source.durationSeconds,cover:source.cover,poi:source.poi,hashtags:source.hashtags,unavailable:source.unavailable};
    });
    fs.writeFileSync(path.join(root,'douyin-collections.json.tmp'),JSON.stringify(exported,null,2));
    fs.renameSync(path.join(root,'douyin-collections.json.tmp'),path.join(root,'douyin-collections.json'));
    Object.assign(report,{fetchedUnique:items.size,added,alreadyStored:items.size-added,storedPlatformTotal:rows.length,storedAllPlatformsTotal:db.prepare('SELECT count(*) AS n FROM items').get().n});
  } finally {db.close();}
}
async function main(){
  lock=fs.openSync(path.join(root,'sync-douyin.lock'),'wx');fs.writeFileSync(lock,String(process.pid));
  context=await chromium.launchPersistentContext(path.join(root,'douyin-profile'),{
    executablePath:'/usr/bin/chromium',headless:true,
    args:['--disable-gpu','--disable-dev-shm-usage'],viewport:{width:1280,height:900},timeout:20000,
  });
  const cookie=(await context.cookies('https://www.douyin.com')).find(x=>x.name==='sessionid');
  if(!cookie)throw new Error('LOGIN_REQUIRED');
  await context.storageState({path:path.join(root,'research-cookies-douyin.json')});
  fs.chmodSync(path.join(root,'research-cookies-douyin.json'),0o600);
  report.cookieExpires=cookie.expires>0?new Date(cookie.expires*1000).toISOString():null;
  const page=context.pages()[0];
  page.on('response',response=>{
    const url=new URL(response.url());
    if(url.hostname!=='www.douyin.com'||url.pathname!=='/aweme/v1/web/aweme/listcollection/')return;
    const task=(async()=>{
      if(!response.ok())throw new Error('Collection HTTP '+response.status());
      const data=await response.json();
      if(data.status_code!==0)throw new Error('Collection platform code '+data.status_code);
      if(!Array.isArray(data.aweme_list))throw new Error('Unexpected collection response');
      const batchKey=String(data.cursor)+':'+data.aweme_list.map(x=>x.aweme_id).join(',');
      if(seenBatches.has(batchKey))return;
      seenBatches.add(batchKey);batches++;
      for(const a of data.aweme_list){const item=normalize(a);items.set(item.id,item);}
      invalidCount=Math.max(invalidCount,Number(data.invalid_item_count)||0);
      invalidAcrossPages+=Number(data.invalid_item_count)||0;
      if(data.has_more===0||data.has_more===false)terminal=true;
      console.log(JSON.stringify({event:'collection-page',batch:batches,count:data.aweme_list.length,unique:items.size,hasMore:Boolean(data.has_more)}));
    })().catch(error=>{failure=error;});
    pending.add(task);task.finally(()=>pending.delete(task));
  });
  await page.goto('https://www.douyin.com/user/self?showTab=favorite_collection',{waitUntil:'domcontentloaded',timeout:45000});
  const tab=page.getByRole('tab',{name:'收藏',exact:true});
  await tab.waitFor({timeout:25000});
  for(let attempt=0;attempt<3;attempt++){
    if(await tab.getAttribute('aria-selected')==='true')break;
    await tab.click();
    await page.waitForFunction(()=>document.querySelector('#semiTabfavorite_collection')?.getAttribute('aria-selected')==='true',null,{timeout:5000}).catch(()=>{});
  }
  if(await tab.getAttribute('aria-selected')!=='true')throw new Error('Collection tab failed to activate');
  const videoTab=page.getByRole('tab',{name:'视频',exact:true});
  await videoTab.waitFor({timeout:15000});
  if(await videoTab.getAttribute('aria-selected')!=='true')await videoTab.click();
  const firstDeadline=Date.now()+20000;
  while(!batches&&!failure&&Date.now()<firstDeadline)await sleep(250);
  if(failure)throw failure;
  if(!batches)throw new Error('No collection response received');
  let stagnant=0;
  const deadline=Date.now()+5*60*1000;
  while(!terminal&&!failure&&Date.now()<deadline){
    const before=batches;
    const last=page.locator('[data-e2e="user-favorite-list"] li').last();
    if(await last.count())await last.scrollIntoViewIfNeeded({timeout:10000});
    await page.mouse.move(900,650);await page.mouse.wheel(0,1800);
    const nextDeadline=Date.now()+10000;
    while(batches===before&&!failure&&!terminal&&Date.now()<nextDeadline)await sleep(250);
    if(batches===before){stagnant++;if(stagnant>=3)break;}else stagnant=0;
    await sleep(1000);
  }
  await Promise.allSettled([...pending]);
  await persist();
  await page.screenshot({path:path.join(root,'douyin-favorites-end.png')});
  Object.assign(report,{status:terminal&&!failure?'success':'partial',terminalPageReached:terminal,batches,maxInvalidItemsReportedInOneResponse:invalidCount,invalidItemsReportedAcrossPages:invalidAcrossPages,finished:new Date().toISOString()});
  if(failure)report.error=failure.message;
  if(!terminal)report.error=report.error||'Pagination did not reach the terminal page';
  saveReport();console.log(JSON.stringify(report));
  if(report.status==='partial')process.exitCode=2;
}
main().catch(async error=>{
  if(items.size)await persist().catch(()=>{});
  Object.assign(report,{status:'failed',error:error.message,batches,finished:new Date().toISOString()});
  saveReport();console.error(JSON.stringify(report));process.exitCode=1;
}).finally(async()=>{
  if(context)await context.close();
  if(lock!==undefined){fs.closeSync(lock);fs.unlinkSync(path.join(root,'sync-douyin.lock'));}
});
