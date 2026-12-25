// Shared answer model for new agents and conservative legacy presentation.
export const STRATEGY_VERSION='answer-first-2';
export const answerStates=['unanswered','partial_usable','usable','needs_identity_resolution'];
const known=f=>['source_claim','externally_verified'].includes(f.status)&&String(f.value||'').trim()&&f.source_ids?.length;
export function answerCoverage(answer){
  const required=(answer?.fields||[]).filter(f=>f.required);
  const answered=required.filter(known).length;
  return {required:required.length,answered,ratio:required.length?answered/required.length:0};
}
export function validateAnswer(answer){
  if(!answer)return;
  const c=answerCoverage(answer),useful=(answer.fields||[]).filter(known);
  if(answer.status==='usable'&&(!c.required||c.answered!==c.required||answer.blocking_gaps.length))throw new Error('A usable answer must answer every required field and have no blocking gap');
  if(answer.status==='partial_usable'&&!useful.length)throw new Error('A partial usable answer requires at least one sourced actionable field');
  if(answer.status==='unanswered'&&useful.length)throw new Error('Sourced actionable fields must remain visible as a partial answer');
}
export function answerFor(result,template='article'){
  if(result?.answer)return {...result.answer,legacy:false};
  const fields=[];
  for(const entity of result?.entities||[])for(const fact of entity.facts||[]){
    if(fields.length>=12)break;
    fields.push({key:'legacy_'+fields.length,label:fact.name,value:fact.value,status:fact.status,source_ids:fact.source_ids||[],required:false});
  }
  // No invented source references: raw presentation strings remain in presentation.
  const useful=fields.some(known);
  return {intent:result?.presentation?.template||template,status:useful?'partial_usable':'unanswered',fields,blocking_gaps:[],nonblocking_gaps:result?.unknowns||[],next_action:result?'按用途补齐关键问题':'等待采集与分析',stop_reason:result?'已有摘要，尚未按关键问题验收':'尚无分析结果',legacy:!!result};
}
