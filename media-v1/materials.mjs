import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {quoteOptions} from './quotations.mjs';
function withQuoteOptions(job){for(const source of job.sources){if(source.retrieval_status==='available_text')source.quote_options=quoteOptions(source.text);else delete source.quote_options;}return job;}
function selectedResearchSources(sources){
  const valid=(sources||[]).map((source,index)=>({source,index})).filter(({source:s})=>/^research_[a-f0-9]{16}$/.test(s.id)&&/^https?:\/\//.test(s.uri)&&['original','external_page'].includes(s.kind));
  const at=s=>typeof s.retrieved_at==='string'&&Number.isFinite(Date.parse(s.retrieved_at))?Date.parse(s.retrieved_at):0;
  const recent=(a,b)=>at(b.source)-at(a.source)||b.index-a.index;
  const evidence=valid.filter(x=>x.source.state==='retrieved').sort(recent).slice(0,60);
  const pointers=valid.filter(x=>x.source.state!=='retrieved').sort(recent).slice(0,Math.min(20,60-evidence.length));
  return [...evidence,...pointers].map(x=>x.source);
}
export const materialDirectory=(root,id)=>path.join(path.resolve(root),'materials',createHash('sha256').update(id).digest('hex').slice(0,32));
export function readMaterials(root,id){try{const value=JSON.parse(fs.readFileSync(path.join(materialDirectory(root,id),'manifest.json'),'utf8'));return value.item_id===id&&value.version===1?value:null;}catch{return null;}}
export function artifactFile(root,id,source){
  const m=readMaterials(root,id);const frame=m?.frames?.find(x=>x.id===source);
  if(!frame||!/^frame-\d{2}\.jpg$/.test(frame.file))return null;
  const file=path.join(materialDirectory(root,id),frame.file);
  try{const st=fs.lstatSync(file);if(!st.isFile()||st.isSymbolicLink()||st.size>3*1024*1024)return null;const bytes=fs.readFileSync(file);if(createHash('sha256').update(bytes).digest('hex')!==frame.sha256)return null;return {file,bytes,mime:'image/jpeg',frame};}catch{return null;}
}
export function enrichJob(root,job){
  const next=structuredClone(job);const original=job.item.url;
  let research;try{research=JSON.parse(fs.readFileSync(path.join(materialDirectory(root,job.item.id),'research.json'),'utf8'));}catch{}
  if(research?.item_id===job.item.id){
    next.sources=next.sources.filter(s=>!/^research_[a-f0-9]+$/.test(s.id));
    for(const s of selectedResearchSources(research.sources)){
      const commentary=s.role==='author_reply'||s.role==='public_comment';
      const text=s.state==='retrieved'?(commentary?'公开评论（'+(s.role==='author_reply'?'作者回复':'普通用户线索')+'，不能视为独立核实）：\n':'')+String(s.text||'').slice(0,24000):'';
      next.sources.push({id:s.id,kind:s.kind,uri:s.uri,retrieval_status:s.state==='retrieved'?'available_text':'pointer_only',text,role:s.role||'third_party_reference',retrieved_at:s.retrieved_at,coverage:JSON.stringify(s.coverage||{}),retrieval_method:s.retrieval_method||'HTTP_GET_bounded_read'});
    }
    if(research.sources.some(s=>s.state==='retrieved'&&s.role==='original_author'&&s.coverage?.text==='source_text_returned')){
      next.item.content.completeness='source_text_returned';
      next.item.content.material_limits=next.item.content.material_limits.filter(x=>!/平台返回摘要/.test(x));
    }
    if(research.sources.some(s=>s.state==='retrieved'&&s.role==='original_author'&&s.coverage?.text_truncated))next.item.content.material_limits.push('原文已取得但只向本轮提供指定正文窗口；可用 investigate(query) 读取对应后文，不能称全篇已读。');
    const stopped=(research.attempts||[]).filter(a=>['restricted','not_found','transient_error'].includes(a.state)).slice(-3);
    for(const a of stopped)next.item.content.material_limits.push('补查 '+a.action+'：'+a.state+'；'+String(a.error||'读取受限').slice(0,180)+'。此状态不代表对象不存在。');
  }
  const m=readMaterials(root,job.item.id);if(!m){next.item.content.material_limits=[...new Set(next.item.content.material_limits)];return withQuoteOptions(next);}
  next.sources=next.sources.filter(s=>s.id!=='audio_transcript'&&!/^frame_\d+$/.test(s.id));
  next.item.content.material_limits=next.item.content.material_limits.filter(x=>!/^提供自动语音|^本次仅处理前|^材料准备未全部完成/.test(x));
  if(m.transcript?.text&&original){
    next.sources.push({id:'audio_transcript',kind:'transcript',uri:original+'#forms-audio-transcript',retrieval_status:'available_text',text:m.transcript.text});
    next.item.content.completeness='multimodal_partial';
    next.item.content.material_limits=next.item.content.material_limits.filter(x=>!/未取得视频全文|不代表已理解视频/.test(x));
    next.item.content.material_limits.push('提供自动语音转写，可能有错字；关键帧仅为抽样，不代表看过全部视频。');
  }
  for(const f of m.frames||[])if(original&&artifactFile(root,job.item.id,f.id))next.sources.push({id:f.id,kind:'image',uri:original+(f.kind==='image'?'#forms-image-'+f.id:'#forms-frame-'+f.at_seconds),retrieval_status:'pointer_only',text:(f.kind==='image'?'已归档的原内容图片副本。':'视频关键帧，时间 '+f.at_seconds+' 秒。')+'使用 collection_material 读取真实图像后才能据此作视觉结论。'});
  if(m.media_kind==='images'&&m.original_image_count>m.frames.length)next.item.content.material_limits.push('本次只归档 '+m.frames.length+'/'+m.original_image_count+' 张原图，其余原图只有链接。');
  if(m.coverage_seconds&&m.duration_seconds>m.coverage_seconds+1)next.item.content.material_limits.push('本次仅处理前 '+m.coverage_seconds+' 秒；视频总长 '+m.duration_seconds+' 秒。');
  if(m.error)next.item.content.material_limits.push('材料准备未全部完成：'+m.error);
  next.item.content.material_limits=[...new Set(next.item.content.material_limits)];
  return withQuoteOptions(next);
}
