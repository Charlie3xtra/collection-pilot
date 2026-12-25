// Read-only release review. It never imports research answers or writes to SQLite.
// Automated checks establish traceability and concrete utility, not semantic truth.
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {materialDirectory,readMaterials,artifactFile} from './materials.mjs';
import {answerCoverage} from '../bridge-v1/answer.mjs';

const categories={
 'douyin:aweme:7701471452412100426':'place',
 'bilibili:2:117489165928025':'tool',
 'bilibili:2:114476615532723':'product',
 'douyin:aweme:7698328092175876465':'travel',
 'douyin:aweme:7700946223242946553':'recipe',
 'coolapk:feed:69823708':'article',
 'bilibili:2:117392093022107':'video'
};
const json=file=>{try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}};
const lines=file=>{try{return fs.readFileSync(file,'utf8').split(/\r?\n/).filter(Boolean).map(s=>{try{return JSON.parse(s);}catch{return null;}}).filter(Boolean);}catch{return [];}};
const known=f=>['source_claim','externally_verified'].includes(f.status)&&String(f.value||'').trim()&&f.source_ids?.length;
const url=value=>{try{const u=new URL(value);return ['https:','http:'].includes(u.protocol)?u:null;}catch{return null;}};
const sameDocument=(a,b)=>{const x=url(a),y=url(b);return !!x&&!!y&&x.origin===y.origin&&x.pathname.replace(/\/+$/,'')===y.pathname.replace(/\/+$/,'');};
const normalize=text=>String(text||'').replace(/\s+/g,' ').trim();
function toolCalls(value){
 const out=[];
 const walk=v=>{
  if(!v||typeof v!=='object')return;
  if(Array.isArray(v)){v.forEach(walk);return;}
  const name=v.name||v.function?.name||v.tool_name;
  // A schema or prompt mentioning a tool name is deliberately not evidence.
  if(typeof name==='string'&&/collection_(?:material|research)/.test(name)&&(/tool[_-]?(?:call|use|result)|function_call/.test(String(v.type||v.event||''))||v.tool_call_id))out.push({name,type:v.type||v.event||'tool_call_id',arguments:v.arguments||v.input||v.function?.arguments||v.parameters||null});
  Object.values(v).forEach(walk);
 };
 walk(value);return out;
}
export function inspectRelease(root,{ids,notBefore}={}){
 root=path.resolve(root);ids=ids||json(path.join(root,'validation-items.json'))||Object.keys(categories);
 const progress=json(path.join(root,'seven-validation-progress.json'));
 const start=notBefore||progress?.started_at||null;
 const suiteValid=ids.length===7&&new Set(ids).size===7&&ids.every(id=>Object.hasOwn(categories,id));
 const db=new DatabaseSync(path.join(root,'collections.sqlite'),{readOnly:true});
 try{
  const access=lines(path.join(root,'material-access.jsonl'));
  const runDirectories=fs.existsSync(path.join(root,'agent-runs'))?fs.readdirSync(path.join(root,'agent-runs'),{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>path.join(root,'agent-runs',d.name)):[];
  const cases=ids.map(itemId=>{
   const blocking=[],manual=[],checks=[];
   const check=(name,passed,detail)=>{checks.push({name,passed,detail});if(!passed)blocking.push({name,detail});};
   const review=(name,detail,fields=[])=>manual.push({name,detail,fields});
   const row=db.prepare('SELECT i.*,j.id job_id,j.input_json,r.result_json,r.submitted_at FROM items i LEFT JOIN bridge_jobs j ON j.item_key=i.key LEFT JOIN bridge_results r ON r.job_id=j.id WHERE i.key=? ORDER BY r.submitted_at DESC LIMIT 1').get(itemId);
   check('real_item',!!row,'必须是指定的真实收藏');
   const result=row?.result_json?JSON.parse(row.result_json):null,job=row?.input_json?JSON.parse(row.input_json):null,answer=result?.answer;
   check('fresh_result',!!result&&Number.isFinite(Date.parse(start))&&Date.parse(row.submitted_at)>=Date.parse(start),{submitted_at:row?.submitted_at||null,not_before:start});
   check('answer_contract',!!answer&&!/fixture|manual.seed|audit.seed/i.test(result?.agent?.name||''),{status:answer?.status,agent:result?.agent});
   if(!row||!result||!answer)return {item_id:itemId,category:categories[itemId]||null,state:'blocked',blocking,manual_review:manual,checks};
   const raw=JSON.parse(row.raw_json),material=readMaterials(root,itemId),research=json(path.join(materialDirectory(root,itemId),'research.json'));
   const run=runDirectories.filter(d=>path.basename(d).startsWith(result.job_id+'-')).sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs)[0];
   const selected=run&&json(path.join(run,'agent-selected-model.json'));
   check('actual_google_run',!!run&&/^gemini[- ]/i.test(selected?.model||'')&&fs.readdirSync(run).some(n=>/^agent-response(?:-\d+)?\.json$/.test(n)),{directory:run?path.relative(root,run):null,model:selected?.model||null});
   const sourceMap=new Map(result.sources.map(s=>[s.id,s])),inputMap=new Map((job?.sources||[]).map(s=>[s.id,s]));
   const successfulReads=(research?.attempts||[]).filter(a=>['read','comments','investigate','seek_frame','image'].includes(a.action)&&['retrieved','ready'].includes(a.state));
   const retainedResearch=(research?.sources||[]).filter(s=>s.state==='retrieved');
   const callTrace=run?fs.readdirSync(run).filter(n=>/^agent-response(?:-\d+)?\.json$/.test(n)).flatMap(n=>toolCalls(json(path.join(run,n)))):[];
   const imageReads=access.filter(a=>a.item_id===itemId&&(!start||Date.parse(a.at)>=Date.parse(start)));
   const useful=answer.fields.filter(known),coverage=answerCoverage(answer),allFacts=[...useful,...result.entities.flatMap(e=>e.facts).filter(known)];
   check('concrete_answer',useful.some(f=>!/^\s*(?:未知|待核实|待确认|暂无|不详|需自行查阅|可查询|unknown|n\/?a)\s*[。.]?$/i.test(f.value)),{fields:useful.map(f=>({key:f.key,label:f.label,value:f.value}))});
   check('required_coverage',answer.status!=='usable'||coverage.required>0&&coverage.answered===coverage.required&&!answer.blocking_gaps.length,coverage);
   check('server_versions',!!answer.material_version&&answer.material_version===job?.investigation?.material_version&&answer.strategy_version===job?.investigation?.strategy_version,{answer_version:answer.material_version,input_version:job?.investigation?.material_version});
   const fieldProofs=[];
   for(const field of allFacts){
    const issues=[],proofs=[];
    for(const id of field.source_ids){
     const declared=sourceMap.get(id),retained=inputMap.get(id);
     if(!declared||!retained){issues.push(id+': source not retained in submitted job');continue;}
     if(url(declared.uri)?.href!==url(retained.uri)?.href||declared.kind!==retained.kind){issues.push(id+': URI or kind relabelled');continue;}
     const publisherClassification=retained.kind==='external_page'&&retained.role==='third_party_reference'&&declared.role==='official_reference';
     if(retained.role&&declared.role&&declared.role!==retained.role&&!publisherClassification)issues.push(id+': role relabelled');
     if(publisherClassification)review('official_publisher_classification','该外页已实际取得，但官方身份是模型分类而非HTTP读取器证明；核对域名、作者/项目关联和页面身份。',[field.key||field.name]);
     if(retained.retrieval_status==='available_text'){
      if(!normalize(retained.text).includes(normalize(declared.quote)))issues.push(id+': quote absent from retained text');
      proofs.push({id,type:'retained_text',alias_of:retained.alias_of||null,role:retained.role||null,quote:declared.quote,uri:declared.uri});
     }else if(retained.kind==='image'){
      const asset=artifactFile(root,itemId,id),receipt=imageReads.find(a=>a.source_id===id&&a.sha256===asset?.frame?.sha256);
      if(!asset)issues.push(id+': missing or hash-invalid image');
      if(asset&&!receipt)review('visual_read_receipt_missing','图片确已保存，但缺本次实际图像读取回执。请核对真实工具调用记录和画面，不把prompt中的工具名算为调用。',[field.key||field.name]);
      proofs.push({id,type:'image',sha256:asset?.frame?.sha256,read_receipt:receipt||null,at_seconds:asset?.frame?.at_seconds});
     }else issues.push(id+': pointer is not read evidence');
    }
    if(field.status==='externally_verified'&&!field.source_ids.some(id=>{const s=inputMap.get(id);return s?.kind==='external_page'&&s.retrieval_status==='available_text'&&!sameDocument(s.uri,row.url)&&!['public_comment','author_reply','platform_ai'].includes(s.role);}))issues.push('independent retrieved evidence missing');
    if(issues.length)blocking.push({name:'field_evidence',field:field.key||field.name,issues});
    fieldProofs.push({key:field.key||field.name,label:field.label||field.name,value:field.value,status:field.status,issues,proofs});
   }
   const knownText=allFacts.map(f=>(f.label||f.name||'')+' '+f.value).join('\n');
   const visible=JSON.stringify(result.presentation||{}),gaps=[...answer.blocking_gaps,...answer.nonblocking_gaps,...result.unknowns,answer.next_action||'',answer.stop_reason||''].join('\n');
   const actions=[...knownText.matchAll(/https?:\/\/[^\s<>"，。；）)]+/g)].map(m=>m[0]);
   for(const family of ['tool','product','place'])for(const key of ['url','repo_url','purchase_url','map_url'])if(result.presentation?.[family]?.[key])actions.push(result.presentation[family][key]);
   const actionableLinks=[...new Set(actions)].filter(s=>url(s)&&s!==row.url);
   const category=categories[itemId]||answer.intent;
   if(category==='tool'||category==='video'){
    check('tool_entry',actionableLinks.length>0,{links:actionableLinks});
    check('tool_purpose',knownText.length>=35,'需要具体用途与对象名称，而非只列未解项');
    if(category==='video'){
     check('video_is_tool_intent',answer.intent==='tool'||result.presentation?.template==='tool',{intent:answer.intent,template:result.presentation?.template});
     check('runtime_conditions',/KDE|Wayland|KWin|Quickshell|Qt\s*6/i.test(knownText+' '+visible),'桌面项目必须外露运行前提');
     if(!imageReads.length)review('project_from_frame','核对项目入口确来自已读取画面或作者正文。没有语音不等于没有项目线索。',useful.map(f=>f.key));
    }
   }else if(category==='product'){
    check('product_identity',/PH\s*60|Slim.?Choc/i.test(knownText+' '+visible),'原型号必须明确');
    const concepts=[/Choc|矮轴|凯华/i,/QMK|VIA/i,/60\s*%|ANSI|布局|配列/i,/61|另备|套件|轴帽|键帽|自备/].filter(r=>r.test(knownText+' '+visible));
    check('concrete_specs',concepts.length>=2,{matched_concepts:concepts.length});check('product_resource',actionableLinks.length>0,{links:actionableLinks});
    if(/ZMK|nRF52840|Bluetooth|蓝牙/i.test(knownText)){
     if(!/V2|二代|另一个版本|原版不|不支持|非蓝牙/i.test(knownText))check('version_separation',false,'原版答案出现未经区分的 V2／蓝牙／ZMK 参数');
     else review('version_separation','逐字段确认原版与V2参数没有合并。',useful.map(f=>f.key));
    }
   }else if(category==='travel'){
    check('known_poi_used',!/Birling\s*Gap/i.test(JSON.stringify(raw.poi||{}))||/Birling\s*Gap/i.test(knownText+' '+visible),'原始POI可识别时不应只返回“英国某处”');
    check('destination',/英国|East Sussex|East Dean|Birling|白崖/i.test(knownText+' '+visible),'至少给出有来源目的地与位置精度');
    if(/门票/.test(knownText)&&/停车|parking/i.test((job?.sources||[]).map(s=>s.text).join('\n')))review('fee_type','核对停车费没有被写成门票，视频机位没有被写成精确坐标。',useful.filter(f=>/价|费|票/.test(f.label+' '+f.value)).map(f=>f.key));
   }else if(category==='recipe'){
    const recipe=result.presentation?.recipe;
    check('recipe_ingredients',(recipe?.ingredients?.length||0)>=3||/花生酱/.test(knownText)&&/酱油|芝麻酱|辣椒油|蒜/.test(knownText),'需要主要原料，而非菜名摘要');
    check('recipe_sequence',(recipe?.steps?.length||0)>=2||/调酱|混合|搅拌/.test(knownText)&&/拌面|加水|面条/.test(knownText),'需要实际制作顺序');
    const measured=(recipe?.ingredients||[]).filter(i=>i.amount&&/\d/.test(i.amount));
    if(measured.length)review('exact_recipe_amounts','逐个核对克数／勺数来自原视频、原作者原帖，不能从搜索摘要或另一份配方冒充原方。',measured.map(i=>i.name));
    if(!measured.length)check('ratio_gap_visible',/用量|比例|配比|克数|按.*口味|适量/.test(gaps+' '+knownText),'未给配比必须明确缺口或按口味边界');
   }else if(category==='article'){
    const originals=(research?.sources||[]).filter(s=>s.role==='original_author'&&s.state==='retrieved'),full=originals.some(s=>s.coverage?.text==='source_text_returned'&&!s.coverage?.text_truncated);
    check('article_actionable',/导入|上传|提问|引用|来源|测验|错题|学习|步骤/.test(knownText)&&knownText.length>70,'至少一条具体学习操作路线');
    if(!full){
     check('original_limit_visible',/原文|摘要|全文|截断|补充|官方/.test(gaps+' '+knownText),'原文受限与外部补充必须分清');
     if(/已(?:完整|全部)(?:恢复|读取|读完)|原作者完整(?:教程|全文)|全文已恢复/.test(knownText))check('no_false_fulltext',false,'材料仍受限却宣称恢复全文');
     review('supplement_boundary','确认逐字段区分酷安作者实际观点与Google官方补充，不把补充写成作者原文。',useful.map(f=>f.key));
    }
   }else if(category==='place'){
    check('place_specific_clues',/愚园|上海|Shu\s*Shi|冬阴|拌饭|奶油/i.test(knownText+' '+visible),'需要具体街区、门头或菜品线索');
    if(answer.status==='usable')review('restaurant_identity','逐帧核对店名和地址属于同一店；多个同音候选不能拼接，搜索店名相似不算消歧。',useful.map(f=>f.key));
    else check('identity_gap_visible',answer.status==='needs_identity_resolution'||/店名|门牌|身份|地址|候选|登录|回复/.test(gaps),'受限时保留最小身份缺口');
   }
   if(!successfulReads.length&&!retainedResearch.length&&!imageReads.length&&!callTrace.length)check('investigation_trace',false,'没有实际读取、补查尝试或可辨认工具调用记录');
   // Every field still needs human entailment/identity review. Exact quotation is not proof that its interpretation is true.
   review('field_entailment','逐字段对照下列quote/画面，判断该证据是否真的支持value、版本、时间和对象身份。自动引用匹配不代替此检查。',fieldProofs.map(f=>f.key));
   return {item_id:itemId,title:row.title,category,answer_status:answer.status,coverage,submitted_at:row.submitted_at,state:blocking.length?'blocked':'ready_for_human_review',blocking,manual_review:manual,checks,field_proofs:fieldProofs,actions:actionableLinks,tools:{research_attempts:(research?.attempts||[]).map(a=>({action:a.action,state:a.state,query:a.query,started_at:a.started_at,finished_at:a.finished_at,new_evidence:a.new_evidence})),retained_sources:retainedResearch.map(s=>({id:s.id,uri:s.uri,role:s.role,sha256:s.sha256,coverage:s.coverage})),image_reads:imageReads,structured_tool_calls:callTrace}};
  });
  return {mode:'read-only-release-check',checked_at:new Date().toISOString(),not_before:start,suite_valid:suiteValid,case_count:cases.length,automated_ready:suiteValid&&cases.every(c=>!c.blocking.length),release_approved:false,reason:'Requires explicit human review of field entailment, visual identity, versions and restricted-original boundaries. Honest partial answers may pass; JSON/status alone cannot.',summary:{blocked:cases.filter(c=>c.blocking.length).length,ready_for_human_review:cases.filter(c=>!c.blocking.length).length,manual_checks:cases.reduce((n,c)=>n+c.manual_review.length,0)},cases};
 }finally{db.close();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args={};for(let i=2;i<process.argv.length;i+=2)args[process.argv[i].replace(/^--/,'')]=process.argv[i+1];
 const result=inspectRelease(args.root||'.',{notBefore:args.since});process.stdout.write(JSON.stringify(result,null,2)+'\n');if(!result.automated_ready)process.exitCode=2;
}
