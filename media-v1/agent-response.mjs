import {classifyFailure,failureInfo} from '../bridge-v1/retry.mjs';
export function upstreamFailure(value){
 const text=typeof value==='string'?value:JSON.stringify(value);
 const kind=/malformed function call|improperly formatted function call/i.test(text)?'validation':classifyFailure(text);
 let retry_at;
 const absolute=text.match(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)/);
 const relative=text.match(/Resets in\s*(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/i);
 if(kind==='quota'){
  if(absolute)retry_at=absolute[0];
  else if(relative&&relative.slice(1).some(Boolean))retry_at=new Date(Date.now()+(Number(relative[1]||0)*3600+Number(relative[2]||0)*60+Number(relative[3]||0)+60)*1000).toISOString();
 }
 return failureInfo(kind,{retry_at});
}
export function failedResponseDraft(stdout,jobId){
 try{const e=JSON.parse(stdout);if(!e.error&&String(e.status).toUpperCase()!=='ERROR')return null;let v=e.structured_output;if(typeof v==='string')v=JSON.parse(v);return v&&typeof v==='object'&&!Array.isArray(v)&&v.job_id===jobId?{candidate:v,error:String(e.error||'Upstream failure').slice(0,2500)}:null;}catch{return null;}
}
export function decodeAgentResponse(stdout,jobId){
 const envelope=JSON.parse(stdout);
 if(envelope.error||String(envelope.status).toUpperCase()==='ERROR'){
  const error=typeof envelope.error==='string'?envelope.error:JSON.stringify(envelope.error||'');
  const failure=upstreamFailure(error);const message=failure.kind==='capacity'?'Agent model capacity unavailable (503)':failure.kind==='network'?'Agent upstream connection ended unexpectedly (EOF)':'Agent upstream request failed: '+failure.kind;
  throw Object.assign(new Error(message),{failure});
 }
 let value=envelope.job_id?envelope:envelope.structured_output||envelope.result||envelope.response;
 if(typeof value==='string')value=JSON.parse(value.trim().replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,''));
 if(!value||typeof value!=='object'||Array.isArray(value)||value.job_id!==jobId)throw new Error('Agent result job_id must equal '+jobId);
 // Preserve the candidate exactly. The outer worker validates the full schema
 // and supplies its precise errors and this candidate to the repair attempt.
 return value;
}
