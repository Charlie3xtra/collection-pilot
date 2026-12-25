import fs from 'node:fs';
import path from 'node:path';
export function quoteRepairHints(job,result){
 return (result.sources||[]).flatMap(source=>{
  const input=job.sources.find(s=>s.id===source.id);
  if(!input||input.retrieval_status!=='available_text'||input.text.includes(source.quote))return [];
  const lines=input.text.split(/\n/).filter(s=>s.trim().length>=12);
  return [{source_id:source.id,rule:'只取支持当前事实的短连续原句，不拼接，不繁简转换；以下片段可逐字复制。',exact_examples:lines.slice(0,3).concat(lines.filter(x=>/免費|免费|平台|開源|开源|支持|\d.*(?:幀|帧|毫秒)/.test(x)).slice(0,5))}];
 });
}
// A failed candidate is a checkpoint, never a new evidence source. Reuse only
// an identical item/material revision, and require a new model/validation pass.
export function recoverDraft(root,job,folder){
 const runs=path.join(root,'agent-runs');let candidates=[];
 try{candidates=fs.readdirSync(runs,{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>path.join(runs,d.name)).filter(p=>p!==folder).sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs);}catch{return null;}
 for(const prior of candidates){
  try{
   if(fs.existsSync(path.join(prior,'accepted.json')))continue;
   const input=JSON.parse(fs.readFileSync(path.join(prior,'job.json'))),result=JSON.parse(fs.readFileSync(path.join(prior,'result.json')));
   if(input.item?.id!==job.item.id||!job.investigation?.material_version||input.investigation?.material_version!==job.investigation.material_version||!result.answer)continue;
   const feedback=JSON.parse(fs.readFileSync(path.join(prior,'validation-feedback.json')));
   result.job_id=job.job_id;
   fs.writeFileSync(path.join(folder,'result.json'),JSON.stringify(result,null,2),{mode:0o600});
   fs.writeFileSync(path.join(folder,'validation-feedback.json'),JSON.stringify({...feedback,quote_hints:quoteRepairHints(job,result),previous_result:path.join(folder,'result.json'),note:'这是相同材料版本的失败草稿，不是已核实结果。只修正具体证据/格式错误，保留有来源的核心答案；短引文逐字摘录，不进行繁简转换。'}),{mode:0o600});
   fs.writeFileSync(path.join(folder,'resumed-from.json'),JSON.stringify({run:path.relative(root,prior),material_version:job.investigation.material_version,recovered_at:new Date().toISOString()}),{mode:0o600});
   return {resumed:true,from:path.relative(root,prior)};
  }catch{}
 }
 return null;
}
