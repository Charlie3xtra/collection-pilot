// Deterministic literal excerpts. No summarization, translation or text repair.
import {createHash} from 'node:crypto';
const minimum=150,target=200,maximum=250,limit=20;
const commentPrefix=/^(?:公开评论（(?:作者回复|普通用户线索)，不能视为独立核实）：\r?\n|公开评论线索（(?:作者回复|普通用户说法)，不能视为独立核实）：\r?\n)/u;
export function quoteOptions(text){
 if(typeof text!=='string'||!text.trim())return [];
 let start=0,prefix;while((prefix=commentPrefix.exec(text.slice(start))))start+=prefix[0].length;
 const parts=[];
 while(start<text.length){
  let end=Math.min(text.length,start+maximum);
  if(end<text.length){
   const window=text.slice(start,end),boundaries=[];
   for(const match of window.matchAll(/(?:\r?\n)+|[。！？!?；;][」』”’）)]*|\.(?=\s)|\s+/gu)){
    const length=match.index+match[0].length;if(length>=minimum&&length<=maximum)boundaries.push(start+length);
   }
   if(boundaries.length)end=boundaries.reduce((best,value)=>Math.abs(value-start-target)<Math.abs(best-start-target)?value:best,boundaries[0]);
   // A long unbroken token may need a code-point boundary rather than a word.
   if(end>start&&/[\uD800-\uDBFF]/u.test(text[end-1])&&/[\uDC00-\uDFFF]/u.test(text[end]||''))end--;
  }
  const value=text.slice(start,end);if(value.trim())parts.push(value);start=end;
 }
 let selected=parts;
 if(parts.length>limit){
  // The read(query) window places its first hit about 2,500 characters in. Keep
  // that head/context, plus distributed later excerpts and the actual ending.
  let head=0,covered=0;while(head<limit&&(head<16||covered<3000)){covered+=parts[head].length;head++;}
  const indexes=new Set(Array.from({length:head},(_,i)=>i)),remaining=limit-head;
  for(let step=1;step<=remaining;step++)indexes.add(head+Math.floor((parts.length-head-1)*step/remaining));
  selected=[...indexes].sort((a,b)=>a-b).map(i=>parts[i]);
 }
 const options=new Map();for(const text of selected.slice(0,limit)){const id='q_'+createHash('sha256').update(text).digest('hex').slice(0,16);if(!options.has(id))options.set(id,{id,text});}
 return [...options.values()];
}

// Shared by the final bridge validator and the pre-submit external-page audit.
// A literal miss returns null; invalid IDs and conflicting dual inputs throw.
export function resolveQuotation(retained,source){
 if(source.quote_id!==undefined){
  if(retained.kind==='image'||retained.retrieval_status!=='available_text')throw Error('quote_id requires an actually retained text source');
  const option=quoteOptions(retained.text).find(option=>option.id===source.quote_id);
  if(!option)throw Error('Unknown quote_id '+source.quote_id+' for retained source '+retained.id);
  if(retained.quote_options){const declared=retained.quote_options.filter(value=>value.id===source.quote_id);if(declared.length!==1||declared[0].text!==option.text)throw Error('Retained quote options were altered or no longer match actual text');}
  const normalize=x=>x.replace(/\s+/g,' ').trim();
  if(source.quote!==undefined&&normalize(source.quote)!==normalize(option.text))throw Error('quote and quote_id conflict; no shortening, rewriting or repair is permitted');
  return option.text;
 }
 const text=retained.text,quote=source.quote;
 if(typeof text!=='string'||typeof quote!=='string'||!quote.trim())return null;
 if(text.includes(quote))return quote;
 const escaped=quote.trim().split(/\s+/).map(part=>part.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('\\s+');
 return new RegExp(escaped,'u').exec(text)?.[0]||null;
}
