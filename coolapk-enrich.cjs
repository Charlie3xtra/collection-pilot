// Public, read-only enrichment. API failures never turn cached full text into a snippet.
const plain=html=>String(html||'').replace(/<[^>]*>/g,' ').replace(/&nbsp;/g,' ').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/\s+/g,' ').trim();
async function enrich(item,{get,comments=12,now=()=>new Date().toISOString()}={}){
 if(item.type!=='feed'||item.unavailable)return item;
 const next={...item,enrichmentCheckedAt:now(),enrichmentBlocked:false},issues=[];
 try{const response=await get('/v6/feed/detail',{id:item.id});const row=response.data;
  if(!row||String(row.id)!==String(item.id)||!row.message)throw Error('Detail missing or identity mismatch');
  const text=plain(row.message);if(Number(row.issummary)!==1&&text.length>=item.description.length){
   next.description=text;next.sourceHtml=row.message;next.contentStatus='source-text-returned';
   next.imageUrls=[...new Set([...(row.picArr||[]),...(item.imageUrls||[])].filter(x=>typeof x==='string'&&/^https?:\/\//.test(x)))];
   next.links=[...new Set([...(item.links||[]),...[...row.message.matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map(x=>{try{return new URL(x[1].replace(/&amp;/g,'&'),'https://www.coolapk.com').href;}catch{return '';}})].filter(x=>/^https?:\/\//.test(x)))];
  }else issues.push('详情仍为摘要或比缓存更短，保留原文');
 }catch(error){issues.push('详情：'+error.message);if(/验证码|captcha|验证|429/i.test(error.message)){next.enrichmentIssues=issues;next.enrichmentBlocked=true;return next;}}
 try{const response=await get('/v6/feed/replyList',{id:item.id,listType:'lastupdate_desc',page:1,firstItem:'',lastItem:'',discussMode:1,feedType:'feed',blockStatus:0,fromFeedAuthor:1});
  const author=Array.isArray(response.data)?response.data:[];
  const hot=await get('/v6/feed/hotReplyList',{id:item.id,page:1,firstItem:'',lastItem:'',discussMode:1});
  const seen=new Set();next.contextSources=[...author,...(Array.isArray(hot.data)?hot.data:[])].filter(r=>r.id&&r.message&&!seen.has(String(r.id))&&seen.add(String(r.id))).slice(0,Math.min(12,Math.max(0,comments))).map(r=>({id:'comment_'+String(r.id).replace(/[^\w]/g,''),uri:item.url+'?replyid='+encodeURIComponent(r.id),text:plain(r.message).slice(0,600),retrieved_at:now(),role:author.some(a=>String(a.id)===String(r.id))?'author_reply':'public_comment'}));
 }catch(error){issues.push('评论：'+error.message);}
 next.enrichmentIssues=issues;return next;
}
module.exports={enrich,plain};
