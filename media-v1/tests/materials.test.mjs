import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Bridge} from '../../bridge-v1/bridge.mjs';
import {materialDirectory,artifactFile,enrichJob} from '../materials.mjs';
import {prepare,appendMaterial,run,sourceAllowed} from '../prepare.mjs';
import {withFileLock} from '../state-file.mjs';
import {cleanupStale} from '../cleanup.mjs';
import {auditExternal} from '../evidence.mjs';
import refreshPointers from '../pointers.cjs';
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'forms-material-test-'));const bridge=new Bridge(root);
 for(const key of ['bilibili:test:1','bilibili:test:2'])bridge.db.prepare('INSERT INTO items(key,platform,title,url,author,first_seen,last_seen,raw_json,source_folders_json) VALUES(?,?,?,?,?,?,?,?,?)').run(key,'bilibili','TEST video','https://www.bilibili.com/video/BVTEST','TEST','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','{}','[]');bridge.seed();
 t.after(()=>{bridge.close();assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('forms-material-test-'));fs.rmSync(root,{recursive:true,force:true});});return {root,bridge};
}
test('prepared transcript and hashed keyframes reach only the selected item and reject tampering',t=>{
 const {root,bridge}=fixture(t);const id='bilibili:test:2';const base=materialDirectory(root,id);fs.mkdirSync(base,{recursive:true});const bytes=Buffer.from([255,216,255,217]);fs.writeFileSync(path.join(base,'frame-01.jpg'),bytes);
 const m={version:1,item_id:id,state:'ready',duration_seconds:500,coverage_seconds:480,transcript:{text:'TEST 转写：店铺地址尚未确认。'},frames:[{id:'frame_1',file:'frame-01.jpg',at_seconds:5,sha256:createHash('sha256').update(bytes).digest('hex')}]};fs.writeFileSync(path.join(base,'manifest.json'),JSON.stringify(m));
 const claim=bridge.claim({worker:'test',item_id:id}).claims[0];assert.equal(claim.job.item.id,id);assert.equal(claim.job.item.content.completeness,'multimodal_partial');assert.ok(claim.job.sources.find(s=>s.id==='audio_transcript').text.includes('TEST 转写'));assert.equal(claim.job.sources.find(s=>s.id==='frame_1').retrieval_status,'pointer_only');assert.ok(claim.job.item.content.material_limits.some(x=>x.includes('500')));
 assert.equal(enrichJob(root,claim.job).sources.filter(s=>s.id==='audio_transcript').length,1);
 assert.equal(bridge.material({item_id:id,source_id:'frame_1'}).data_base64,bytes.toString('base64'));assert.equal(artifactFile(root,id,'../../web-auth.json'),null);
 fs.writeFileSync(path.join(base,'frame-01.jpg'),'tampered');assert.equal(artifactFile(root,id,'frame_1'),null);assert.throws(()=>bridge.material({item_id:id,source_id:'frame_1'}),{code:'MATERIAL_NOT_FOUND'});
 assert.equal(bridge.claim({worker:'other',item_id:'bilibili:test:1'}).claims.length,1);
});

test('sixty newer search pointers cannot evict retained map address evidence from refresh, quote audit or submission',async t=>{
 const {root,bridge}=fixture(t),id='bilibili:test:1',claim=bridge.claim({worker:'map-evidence-regression',item_id:id}).claims[0],base=materialDirectory(root,id);fs.mkdirSync(base,{recursive:true});
 const source={id:'research_0123456789abcdef',kind:'external_page',uri:'https://map.baidu.com/search/Shanghai%20Le%20Vin/?querytype=s',state:'retrieved',role:'third_party_reference',text:'TEST Le Vin·Wine酒場\nTEST 静安区长乐路936号沿街店铺\n公开地图实际商户卡片：TEST Le Vin·Wine酒場，TEST 静安区长乐路936号沿街店铺。',retrieved_at:'2026-11-12T10:00:00Z',coverage:{actual_page_read:true,actual_rendered_dom:true,candidate_only:true,identity_confirmed:false},retrieval_method:'baidu_public_map_browser_search'};
 const pointers=Array.from({length:60},(_,i)=>({id:'research_'+(i+1).toString(16).padStart(16,'0'),kind:'external_page',uri:'https://example.invalid/clue/'+i,state:'discovered',text:'TEST SEARCH CLUE',retrieved_at:'2026-11-12T11:00:00Z'}));
 fs.writeFileSync(path.join(base,'research.json'),JSON.stringify({item_id:id,sources:[source,...pointers],attempts:[]}));
 const fresh=bridge.refreshInput({job_id:claim.job.job_id,lease_token:claim.lease_token}),retained=fresh.sources.find(s=>s.id===source.id),researchSources=fresh.sources.filter(s=>s.id.startsWith('research_'));
 assert.ok(retained);assert.equal(retained.retrieval_status,'available_text');assert.equal(retained.role,source.role);assert.equal(retained.retrieval_method,source.retrieval_method);assert.equal(JSON.parse(retained.coverage).actual_rendered_dom,true);assert.equal(researchSources.length,21);assert.equal(researchSources.filter(s=>s.retrieval_status==='pointer_only').length,20);assert.ok(researchSources.some(s=>s.uri===pointers.at(-1).uri));assert.ok(!researchSources.some(s=>s.uri===pointers[0].uri));
 const quote=retained.quote_options.find(q=>q.text.includes('长乐路936号'));assert.ok(quote);
 const value={protocol_version:'1.0',job_id:claim.job.job_id,status:'needs_review',summary:'TEST 地图候选已取得地址，仍待与原收藏身份核对。',categories:['测试'],tags:[],entities:[],sources:[{id:source.id,kind:source.kind,uri:source.uri,quote_id:quote.id,retrieved_at:source.retrieved_at}],unknowns:['TEST 身份待核对'],agent:{name:'retained-map-test'},answer:{intent:'place',status:'needs_identity_resolution',fields:[{key:'candidate_address',label:'TEST 地图候选地址',value:'TEST 静安区长乐路936号沿街店铺',status:'externally_verified',source_ids:[source.id],required:true}],blocking_gaps:['TEST 候选身份尚未消歧'],nonblocking_gaps:[]},presentation:{template:'place',place:{name:'TEST 地图候选 Le Vin',address:'TEST 静安区长乐路936号沿街店铺'}}};
 const audit=await auditExternal(fresh,value);assert.deepEqual(audit.issues,[]);assert.equal(bridge.submit({lease_token:claim.lease_token,result:value}).accepted,true);
 const stored=bridge.results().results[0].result;assert.ok(stored.sources[0].quote.includes('长乐路936号'));assert.equal(stored.answer.fields[0].source_ids[0],source.id);assert.equal(stored.presentation.place.address,'TEST 静安区长乐路936号沿街店铺');
});

test('research evidence is bounded at sixty and newest retrievals outrank array order and discovery pointers',t=>{
 const {root}=fixture(t),id='bilibili:test:1',base=materialDirectory(root,id);fs.mkdirSync(base,{recursive:true});
 const evidence=Array.from({length:65},(_,i)=>({id:'research_'+(i+1).toString(16).padStart(16,'0'),kind:'external_page',uri:'https://example.invalid/evidence/'+i,state:'retrieved',text:'TEST retained evidence '+i,retrieved_at:new Date(Date.parse('2026-11-12T10:00:00Z')+i*1000).toISOString()}));
 const pointers=Array.from({length:60},(_,i)=>({id:'research_'+(100+i).toString(16).padStart(16,'0'),kind:'external_page',uri:'https://example.invalid/clue/'+i,state:'discovered',text:'TEST SEARCH CLUE',retrieved_at:'2026-11-12T11:00:00Z'}));
 fs.writeFileSync(path.join(base,'research.json'),JSON.stringify({item_id:id,sources:[...evidence.toReversed(),...pointers],attempts:[]}));
 const job=enrichJob(root,{item:{id,url:'https://www.bilibili.com/video/BVTEST',content:{material_limits:[]}},sources:[]});assert.equal(job.sources.length,60);assert.ok(job.sources.every(s=>s.retrieval_status==='available_text'&&s.quote_options.length));assert.equal(job.sources[0].id,evidence.at(-1).id);assert.equal(job.sources.at(-1).id,evidence[5].id);assert.ok(!job.sources.some(s=>s.id===evidence[0].id));
});
test('bounded commands terminate and download hosts reject arbitrary or insecure targets',async()=>{
 assert.equal(sourceAllowed('http://v.example.douyinvod.com/a'),false);assert.equal(sourceAllowed('https://127.0.0.1/a'),false);assert.equal(sourceAllowed('https://douyinvod.com.evil.example/a'),false);assert.equal(sourceAllowed('https://v3.example.douyinvod.com/a'),true);
 await assert.rejects(run([process.execPath,'-e','setInterval(()=>{},1000)'],{timeout:70}),/timed out/);
});
test('expiring platform URLs refresh without altering archived text or availability',()=>{
 const old={description:'ORIGINAL',publishedAt:1,unavailable:false,cover:'https://old.example/cover',imageUrls:['old-image'],playbackUrls:['old-video']};
 const next=refreshPointers(old,{description:'CHANGED',publishedAt:2,unavailable:true,cover:'https://new.example/cover',imageUrls:['new-image'],playbackUrls:['new-video']});
 assert.equal(next.description,'ORIGINAL');assert.equal(next.publishedAt,1);assert.equal(next.unavailable,false);assert.deepEqual(next.playbackUrls,['new-video']);assert.deepEqual(old.playbackUrls,['old-video']);assert.deepEqual(refreshPointers(old,{imageUrls:[],playbackUrls:[],cover:null}),old);
});
test('manual requests prioritize one active job and create a revision without losing the prior result',t=>{
 const {root,bridge}=fixture(t);const id='bilibili:test:1';const first=bridge.requestAnalysis({item_id:id});assert.equal(first.new_revision,false);assert.equal(bridge.requestAnalysis({item_id:id}).job_id,first.job_id);
 const claim=bridge.claim({worker:'manual-test',item_id:id}).claims[0];
 const value={protocol_version:'1.0',job_id:claim.job.job_id,status:'needs_review',summary:'TEST result',categories:['测试'],tags:[],entities:[],sources:[],unknowns:['TEST missing video'],agent:{name:'fixture'}};
 bridge.submit({lease_token:claim.lease_token,result:value});
 const next=bridge.requestAnalysis({item_id:id});assert.notEqual(next.job_id,first.job_id);assert.equal(next.new_revision,true);assert.equal(bridge.results().total,1);assert.equal(bridge.claim({worker:'revision-test',item_id:id}).claims[0].job.job_id,next.job_id);
 assert.equal(bridge.db.prepare('SELECT count(*) AS n FROM analysis_requests WHERE item_key=?').get(id).n,1);
});
test('real FFmpeg extracts uncut frames and removes temporary media after a transcriber failure',async t=>{
 if(!fs.existsSync('/usr/bin/ffmpeg')){t.skip('Requires the server FFmpeg runtime');return;}
 const {root,bridge}=fixture(t);const input=path.join(root,'TEST-generated.mp4');
 await run(['/usr/bin/ffmpeg','-nostdin','-loglevel','error','-f','lavfi','-i','color=c=blue:s=160x90:d=2','-f','lavfi','-i','sine=frequency=440:duration=2','-c:v','mpeg4','-c:a','aac','-shortest',input]);
 const m=await prepare(root,'bilibili:test:1',{fixtureInput:input,config:{frame_count:2,transcriber:{argv:[process.execPath,'-e','process.exit(2)']}}});
 assert.equal(m.state,'partial');assert.equal(m.frames.length,2);assert.ok(m.error.includes('exited 2'));assert.equal(fs.readdirSync(materialDirectory(root,'bilibili:test:1')).some(x=>x.startsWith('working-')),false);assert.ok(artifactFile(root,'bilibili:test:1','frame_1'));
 const zoom=bridge.material({item_id:'bilibili:test:1',source_id:'frame_1',region:{x:0,y:0.5,width:1,height:0.5},rotate:180});assert.equal(zoom.transformed,true);assert.equal(Buffer.from(zoom.data_base64,'base64').subarray(0,2).toString('hex'),'ffd8');
 assert.throws(()=>bridge.material({item_id:'bilibili:test:1',source_id:'frame_1',region:{x:0.8,y:0,width:0.9,height:1}}),{code:'MATERIAL_INVALID'});
});
test('picture posts retain original aspect ratio and interrupted media cleanup preserves archives and active work',async t=>{
 if(!fs.existsSync('/usr/bin/ffmpeg')){t.skip('Requires server FFmpeg');return;}
 const {root,bridge}=fixture(t);const id='bilibili:test:1';bridge.db.prepare('UPDATE items SET platform=?,raw_json=? WHERE key=?').run('coolapk',JSON.stringify({imageUrls:['https://image.coolapk.com/TEST.jpg']}),id);
 const input=path.join(root,'TEST-picture.jpg');await run(['/usr/bin/ffmpeg','-nostdin','-loglevel','error','-f','lavfi','-i','color=c=red:s=90x160','-frames:v','1',input]);
 const m=await prepare(root,id,{fixtureInput:input,config:{}});assert.equal(m.state,'ready');assert.equal(m.media_kind,'images');assert.equal(m.frames.length,1);fs.unlinkSync(input);
 const image=artifactFile(root,id,'frame_1');assert.ok(image);const info=JSON.parse(await run(['/usr/bin/ffprobe','-v','error','-show_streams','-of','json',image.file]));assert.equal(info.streams[0].width,90);assert.equal(info.streams[0].height,160);
 const base=materialDirectory(root,id);const stale=path.join(base,'working-interrupted'),recent=path.join(base,'working-recent');fs.mkdirSync(stale);fs.mkdirSync(recent);fs.writeFileSync(path.join(stale,'TEST-temporary-video'),'TEST');const old=new Date(Date.now()-5*3600000);fs.utimesSync(stale,old,old);
 fs.writeFileSync(path.join(base,'prepare.lock'),JSON.stringify({pid:process.pid,at:Date.now()}));assert.equal(cleanupStale(root).removed,0);fs.unlinkSync(path.join(base,'prepare.lock'));assert.equal(cleanupStale(root).removed,1);assert.ok(fs.existsSync(recent));assert.ok(artifactFile(root,id,'frame_1'));
});

test('different items share one heavy-media slot; busy preserves old artifacts, retry works, and warm cache bypasses the slot', {timeout:30000},async t=>{
 if(!fs.existsSync('/usr/bin/ffmpeg')){t.skip('Requires server FFmpeg');return;}
 const {root}=fixture(t),firstId='bilibili:test:1',secondId='bilibili:test:2',input=path.join(root,'TEST-heavy-source.mp4');
 await run(['/usr/bin/ffmpeg','-nostdin','-loglevel','error','-f','lavfi','-i','color=c=blue:s=160x90:d=2','-f','lavfi','-i','sine=frequency=440:duration=2','-c:v','mpeg4','-c:a','aac','-shortest',input]);
 const secondBase=materialDirectory(root,secondId);fs.mkdirSync(secondBase,{recursive:true});const oldFile=path.join(secondBase,'frame-01.jpg');
 await run(['/usr/bin/ffmpeg','-nostdin','-loglevel','error','-ss','0','-i',input,'-frames:v','1',oldFile]);
 const bytes=fs.readFileSync(oldFile),old={version:1,item_id:secondId,state:'partial',frames:[{id:'frame_1',file:'frame-01.jpg',at_seconds:0,sha256:createHash('sha256').update(bytes).digest('hex')}]};
 fs.writeFileSync(path.join(secondBase,'manifest.json'),JSON.stringify(old));const before=fs.readFileSync(path.join(secondBase,'manifest.json'),'utf8');
 const marker=path.join(root,'TEST-transcriber-state'),script=path.join(root,'TEST-slow-transcriber.cjs');
 fs.writeFileSync(script,"const fs=require('node:fs');const [marker,out]=process.argv.slice(2);fs.writeFileSync(marker,'active');setTimeout(()=>{fs.writeFileSync(out+'.txt','TEST actual retained transcript');fs.appendFileSync(marker,'\\nfinished');},3000);");
 const first=prepare(root,firstId,{fixtureInput:input,config:{frame_count:2,transcriber:{argv:[process.execPath,script,marker,'{output}']}}});let prepared;
 try{
  const deadline=Date.now()+15000;while(!fs.existsSync(marker)&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));assert.ok(fs.existsSync(marker),'first item reached its actual heavy transcription');
  const blocked=await appendMaterial(root,secondId,{at_seconds:1.4,fixtureInput:input,config:{}});assert.equal(blocked.state,'busy');assert.equal(fs.readFileSync(path.join(secondBase,'manifest.json'),'utf8'),before);assert.deepEqual(artifactFile(root,secondId,'frame_1').bytes,bytes);assert.equal(fs.readdirSync(secondBase).some(x=>x.startsWith('working-')),false);
 }finally{prepared=await first;}
 assert.equal(prepared.state,'ready');assert.equal(fs.existsSync(path.join(root,'media-heavy.lock')),false);
 const retried=await appendMaterial(root,secondId,{at_seconds:1.4,fixtureInput:input,config:{}});assert.equal(retried.state,'ready');assert.ok(artifactFile(root,secondId,retried.source_id));assert.ok(artifactFile(root,secondId,'frame_1'));
 await withFileLock(path.join(root,'media-heavy.lock'),async()=>{
  const warm=await prepare(root,secondId,{fixtureInput:input,config:{}});assert.equal(warm.frames.length,2);
  const cached=await appendMaterial(root,secondId,{at_seconds:1.4,fixtureInput:input,config:{}});assert.equal(cached.cached,true);assert.equal(cached.source_id,retried.source_id);
 });
});

test('a stale item lock is recovered inside the already-owned global slot without recursive reacquisition', {timeout:15000},async t=>{
 if(!fs.existsSync('/usr/bin/ffmpeg')){t.skip('Requires server FFmpeg');return;}
 const {root}=fixture(t),id='bilibili:test:1',input=path.join(root,'TEST-stale-source.mp4'),base=materialDirectory(root,id);fs.mkdirSync(base,{recursive:true});
 await run(['/usr/bin/ffmpeg','-nostdin','-loglevel','error','-f','lavfi','-i','color=c=red:s=160x90:d=2','-c:v','mpeg4',input]);fs.writeFileSync(path.join(base,'prepare.lock'),JSON.stringify({pid:2147483647,at:1}));
 const result=await prepare(root,id,{fixtureInput:input,config:{frame_count:2}});assert.equal(result.state,'ready');assert.equal(result.frames.length,2);assert.equal(fs.existsSync(path.join(root,'media-heavy.lock')),false);assert.equal(fs.existsSync(path.join(base,'prepare.lock')),false);
});
